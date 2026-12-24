// Extra environment variables for the agent pod, set in the dashboard (Harness/Runtime):
//   podEnv  names of variables from the agent's Secrets & variables, separated by commas or one per line.
// Their values only reach the adapter during a run (resolved by Paperclip); the adapter stores them in
// the Secret <name>-env and the pod reads it with envFrom. On save in the dashboard the plugin keeps the
// stored values of names still listed and drops the ones removed. Names used by the adapter itself
// (Slack, Hermes, API server, model keys, proxy, time zone) are refused.
// Used by the adapter (index.js, with values) and by the plugin on save (without values).
import { createHash } from "node:crypto";
import { kubectl, applyObjects } from "./k8s.js";

const ANNOTATION = "hermes-kubernetes.arretadobit.com/env-checksum";
export const envSecretName = (name) => `${name}-env`;

const VAR = /^[A-Z_][A-Z0-9_]{0,63}$/;
const RESERVED = /^(SLACK_|HERMES_|API_SERVER_|ANTHROPIC_|OPENAI_|HTTPS?_PROXY$|NO_PROXY$|ALL_PROXY$|TZ$|PATH$|HOME$|TERMINAL_CWD$|KUBERNETES_)/i;

// "A, B\nC" -> { names: ["A","B","C"], invalid: [...] }
export function parsePodEnv(text) {
  const names = [], invalid = [];
  for (const raw of String(text ?? "").split(/[\s,;]+/)) {
    const s = raw.trim();
    if (!s) continue;
    if (VAR.test(s) && !RESERVED.test(s)) { if (!names.includes(s)) names.push(s); } else invalid.push(s);
  }
  return { names, invalid };
}

function valueFrom(env, key) {
  const e = env && typeof env === "object" ? env : {};
  const v = e[key];
  return typeof v === "string" ? v : typeof v?.value === "string" ? v.value : "";
}

async function readSecret(name) {
  try {
    const s = JSON.parse(await kubectl(["get", "secret", envSecretName(name), "-o", "json"]));
    const data = {};
    for (const [k, v] of Object.entries(s.data ?? {})) data[k] = Buffer.from(v, "base64").toString("utf8");
    return { data, checksum: s.metadata?.annotations?.[ANNOTATION] ?? "" };
  } catch { return null; }
}

async function podState(name) {
  try {
    const s = JSON.parse(await kubectl(["get", "statefulset", name, "-o", "json"]));
    const tpl = s.spec?.template ?? {};
    const c = (tpl.spec?.containers ?? []).find((x) => x.name === "hermes") ?? {};
    const wired = (c.envFrom ?? []).some((f) => f.secretRef?.name === envSecretName(name));
    return { wired, checksum: tpl.metadata?.annotations?.[ANNOTATION] ?? "", envFrom: c.envFrom ?? [] };
  } catch { return { wired: false, checksum: "", envFrom: [] }; }
}

function patchContainer(name, envFrom, checksum) {
  const body = { spec: { template: {
    metadata: { annotations: { [ANNOTATION]: checksum } },
    spec: { containers: [{ name: "hermes", envFrom }] },
  } } };
  return kubectl(["patch", "statefulset", name, "--type", "strategic", "-p", JSON.stringify(body)]);
}

// Desired state x current. valuesEnv: ctx.config.env in the adapter (null in the plugin).
// allowRollout=false: do not restart the pod now (agent running): left for the next run.
// Returns { state: off|on, names, missing, changed, pending }.
export async function applyPodEnv({ name, labels, config, valuesEnv = null, allowRollout = true, log = async () => {} }) {
  const { names, invalid } = parsePodEnv(config?.podEnv);
  if (invalid.length) await log(`[hermes-kubernetes] variáveis no pod: ignoradas (nome inválido ou reservado): ${invalid.join(", ")}\n`);
  const current = await readSecret(name);
  const pod = await podState(name);
  const others = pod.envFrom.filter((f) => f.secretRef?.name !== envSecretName(name));

  if (!names.length) {
    if (!current && !pod.wired) return { state: "off", names: [], missing: [], changed: false, pending: false };
    if (!allowRollout) return { state: "off", names: [], missing: [], changed: false, pending: true };
    await log("[hermes-kubernetes] variáveis no pod: nenhuma configurada; removendo; reiniciando o pod\n");
    if (pod.wired) {
      await patchContainer(name, others, "");
      await kubectl(["rollout", "status", `statefulset/${name}`, "--timeout=240s"]);
    }
    await kubectl(["delete", "secret", envSecretName(name), "--ignore-not-found", "--wait=false"]);
    return { state: "off", names: [], missing: [], changed: true, pending: false };
  }

  const desired = {}, missing = [];
  for (const k of names) {
    const v = valueFrom(valuesEnv, k) || current?.data?.[k] || "";
    if (!v) { missing.push(k); continue; }
    if (/[\r\n]/.test(v)) throw new Error(`Hermes Kubernetes: ${k} contém quebra de linha.`);
    desired[k] = v;
  }
  if (missing.length) await log(`[hermes-kubernetes] variáveis no pod sem valor ainda (chegam na próxima execução): ${missing.join(", ")}\n`);
  const keys = Object.keys(desired).sort();
  const checksum = createHash("sha256").update(JSON.stringify(keys.map((k) => [k, desired[k]]))).digest("hex").slice(0, 16);
  if (current?.checksum === checksum && pod.wired && pod.checksum === checksum) {
    return { state: "on", names: keys, missing, changed: false, pending: false };
  }
  if (current?.checksum !== checksum) {
    // stringData only adds keys: drop the Secret first when a name was removed.
    if (current && Object.keys(current.data).some((k) => !(k in desired))) {
      await kubectl(["delete", "secret", envSecretName(name), "--ignore-not-found"]);
    }
    await applyObjects({
      apiVersion: "v1", kind: "Secret", type: "Opaque",
      metadata: { name: envSecretName(name), labels: { ...labels, "app.kubernetes.io/component": "env" },
        annotations: { [ANNOTATION]: checksum } },
      stringData: desired,
    });
  }
  if (!allowRollout) return { state: "on", names: keys, missing, changed: true, pending: true };
  await log(`[hermes-kubernetes] variáveis no pod: aplicando ${keys.join(", ") || "nenhuma"}; reiniciando o pod\n`);
  await patchContainer(name, [...others, { secretRef: { name: envSecretName(name) } }], checksum);
  await kubectl(["rollout", "status", `statefulset/${name}`, "--timeout=240s"]);
  return { state: "on", names: keys, missing, changed: true, pending: false };
}
