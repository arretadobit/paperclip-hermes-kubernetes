// Código compartilhado (adapter + plugin): recursos do Hermes no k3s via kubectl.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentPolicy, proxyEnv, effectiveRules, ensureProxy, removeProxy, pushAllow, proxyName } from "./egress.js";

export const NAMESPACE = process.env.PAPERCLIP_HERMES_K8S_NAMESPACE || "hermes-kubernetes";
export const KUBECONFIG = process.env.PAPERCLIP_HERMES_K8S_KUBECONFIG || join(homedir(), ".paperclip", "hermes-kubernetes", "kubeconfig");
export const KUBECTL = process.env.PAPERCLIP_HERMES_K8S_KUBECTL || "/usr/local/bin/kubectl";
export const IMAGE = process.env.PAPERCLIP_HERMES_K8S_IMAGE
  || "docker.io/nousresearch/hermes-agent@sha256:08cb9e4a747055943ab6e7d9c3940c1a622cd032e7bf2f0c63cf9afcb080158a";
export const DEFAULT_MODEL = "claude-sonnet-5-5";
// CPU reserved per agent pod. Agents sit idle waiting for messages most of the time, so the reservation is
// nominal (the limit stays at 2 cores). Without a request Kubernetes would reserve the whole limit.
export const CPU_REQUEST = process.env.PAPERCLIP_HERMES_K8S_CPU_REQUEST || "10m";
// HERMES_HOME do pod (PVC) e pasta de trabalho fixa (TERMINAL_CWD): é nela que o Hermes procura o HERMES.md.
export const HERMES_HOME = "/opt/data";
export const WORKSPACE = `${HERMES_HOME}/workspace`;
// Modelos Anthropic oferecidos nas listas do dashboard (wizard, agente e plugin).
export const MODELS = [
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2" },
];
// URL do Paperclip vista de dentro dos pods (host precisa ser IP: vira ipBlock na NetworkPolicy). Obrigatória.
// Ordem: env PAPERCLIP_HERMES_K8S_PAPERCLIP_URL (processo do servidor) -> ConfigMap hermes-kubernetes-config, chave paperclipUrl
// (o worker do plugin não herda o env do serviço, então o ConfigMap é a fonte comum).
export const CONFIGMAP = "hermes-kubernetes-config";
export async function paperclipUrl() {
  let raw = str(process.env.PAPERCLIP_HERMES_K8S_PAPERCLIP_URL);
  if (!raw) {
    try { raw = str(await kubectl(["get", "configmap", CONFIGMAP, "-o", "jsonpath={.data.paperclipUrl}"])); } catch {}
  }
  raw = raw.replace(/\/+$/, "");
  if (!raw) throw new Error(`Hermes Kubernetes: defina paperclipUrl no ConfigMap ${CONFIGMAP} (ex.: http://<ip-do-servidor>:3100).`);
  const u = new URL(raw);
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(u.hostname)) throw new Error("Hermes Kubernetes: paperclipUrl precisa usar IP (NetworkPolicy).");
  return { url: raw, host: u.hostname, port: Number(u.port || (u.protocol === "https:" ? 443 : 80)) };
}

export const PRIVATE_V4 = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10", "127.0.0.0/8"];

export function str(v) { return typeof v === "string" ? v.trim() : ""; }

export function kubectl(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(KUBECTL, ["--kubeconfig", KUBECONFIG, "-n", NAMESPACE, ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 240_000);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else {
        const msg = err.split("\n").filter((l) => l && !l.includes("level=warning")).join(" ").slice(0, 400);
        reject(new Error(`kubectl ${args[0]} falhou (${code}): ${msg}`));
      }
    });
    child.stdin.end(input ?? "");
  });
}

const FIELD_MANAGER = "hermes-kubernetes";
// Secrets vão por server-side apply com "data" em base64: o apply comum guarda uma cópia do objeto inteiro
// (valores incluídos) na anotação last-applied-configuration, que aparece em describe/get -o yaml.
// O resto continua no apply comum. Também apaga cópias deixadas por versões anteriores.
const LAST_APPLIED = "kubectl.kubernetes.io/last-applied-configuration";
export async function applyObjects(obj) {
  const items = obj?.kind === "List" ? obj.items : [obj];
  const secrets = items.filter((i) => i.kind === "Secret"), rest = items.filter((i) => i.kind !== "Secret");
  for (const s of secrets) {
    const data = { ...(s.data ?? {}) };
    for (const [k, v] of Object.entries(s.stringData ?? {})) data[k] = Buffer.from(String(v), "utf8").toString("base64");
    const { stringData, ...clean } = s;
    const annotations = { ...(clean.metadata?.annotations ?? {}) };
    delete annotations[LAST_APPLIED];
    await kubectl(["apply", "--server-side", "--force-conflicts", `--field-manager=${FIELD_MANAGER}`, "-f", "-"],
      JSON.stringify({ ...clean, metadata: { ...clean.metadata, annotations }, data }));
    await kubectl(["annotate", "secret", s.metadata.name, `${LAST_APPLIED}-`]).catch(() => {});
  }
  if (rest.length) await kubectl(["apply", "-f", "-"], JSON.stringify(obj?.kind === "List" ? { ...obj, items: rest } : rest[0]));
}

export function resourceName(agentId) {
  return `hermes-${String(agentId).replace(/[^a-f0-9]/gi, "").toLowerCase().slice(0, 12)}`;
}
export function agentSelector(agentId) { return `paperclip.ing/agent-id=${agentId}`; }

export function labelsFor(agentId, companyId) {
  return {
    "app.kubernetes.io/name": "hermes",
    "app.kubernetes.io/managed-by": "hermes-kubernetes",
    "paperclip.ing/agent-id": String(agentId),
    "paperclip.ing/company-id": String(companyId),
  };
}

const START = [
  "/opt/hermes/docker/stage2-hook.sh",
  "mkdir -p \"$TERMINAL_CWD\"",
  "H=/opt/hermes/.venv/bin/hermes",
  "$H config set model.provider anthropic >/dev/null",
  "$H config set model.default \"$HERMES_MODEL\" >/dev/null",
  "($H config unset model.base_url >/dev/null 2>&1 || true)",
  "$H config set updates.check false >/dev/null",
  "$H config set security.allow_lazy_installs false >/dev/null",
  "exec /opt/hermes/docker/main-wrapper.sh gateway run",
].join(" && ");

export function selectorFor(agentId) { return { "app.kubernetes.io/name": "hermes", "paperclip.ing/agent-id": String(agentId) }; }

function manifests({ name, agentId, companyId, apiServerKey, anthropicKey, model, replicas, pc, mode, proxyIp }) {
  const labels = labelsFor(agentId, companyId);
  const selector = selectorFor(agentId);
  const checksum = createHash("sha256").update(`${anthropicKey}\n${apiServerKey}`).digest("hex").slice(0, 16);
  return { apiVersion: "v1", kind: "List", items: [
    { apiVersion: "v1", kind: "Secret", metadata: { name, labels }, type: "Opaque",
      stringData: { API_SERVER_KEY: apiServerKey, ANTHROPIC_API_KEY: anthropicKey } },
    { apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: { name, labels },
      spec: { accessModes: ["ReadWriteOnce"], storageClassName: "local-path", resources: { requests: { storage: "5Gi" } } } },
    { apiVersion: "v1", kind: "Service", metadata: { name, labels },
      spec: { type: "NodePort", externalTrafficPolicy: "Local", selector, ports: [{ name: "api", port: 8642, targetPort: 8642 }] } },
    agentPolicy({ name, labels, selector, mode, pc }),
    { apiVersion: "apps/v1", kind: "StatefulSet", metadata: { name, labels },
      spec: { replicas, serviceName: name, selector: { matchLabels: selector },
        persistentVolumeClaimRetentionPolicy: { whenDeleted: "Retain", whenScaled: "Retain" },
        template: {
          metadata: { labels, annotations: { "hermes-kubernetes.arretadobit.com/config-checksum": checksum } },
          spec: {
            automountServiceAccountToken: false, enableServiceLinks: false, shareProcessNamespace: true,
            terminationGracePeriodSeconds: 30,
            securityContext: { runAsNonRoot: true, runAsUser: 10000, runAsGroup: 10000, fsGroup: 10000,
              seccompProfile: { type: "RuntimeDefault" } },
            containers: [{
              name: "hermes", image: IMAGE, imagePullPolicy: "IfNotPresent",
              command: ["/bin/sh", "-c", START],
              env: [
                { name: "HERMES_HOME", value: HERMES_HOME },
                { name: "TERMINAL_CWD", value: WORKSPACE },
                { name: "HERMES_MODEL", value: model },
                { name: "API_SERVER_ENABLED", value: "true" },
                { name: "API_SERVER_HOST", value: "0.0.0.0" },
                { name: "API_SERVER_PORT", value: "8642" },
                { name: "API_SERVER_KEY", valueFrom: { secretKeyRef: { name, key: "API_SERVER_KEY" } } },
                { name: "ANTHROPIC_API_KEY", valueFrom: { secretKeyRef: { name, key: "ANTHROPIC_API_KEY" } } },
                ...proxyEnv(mode, proxyIp, pc),
              ],
              ports: [{ containerPort: 8642, name: "api" }],
              securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
              resources: { requests: { cpu: CPU_REQUEST, memory: "512Mi" }, limits: { cpu: "2", memory: "2Gi" } },
              readinessProbe: { httpGet: { path: "/health", port: 8642 }, periodSeconds: 5, failureThreshold: 3 },
              livenessProbe: { httpGet: { path: "/health", port: 8642 }, initialDelaySeconds: 120, periodSeconds: 30 },
              volumeMounts: [{ name: "data", mountPath: "/opt/data" }, { name: "tmp", mountPath: "/tmp" }],
            }],
            volumes: [{ name: "data", persistentVolumeClaim: { claimName: name } }, { name: "tmp", emptyDir: {} }],
          },
        } } },
  ] };
}

export async function readApiServerKey(name) {
  try {
    const out = await kubectl(["get", "secret", name, "-o", "jsonpath={.data.API_SERVER_KEY}"]);
    const v = Buffer.from(out.trim(), "base64").toString("utf8");
    return v.length >= 16 ? v : null;
  } catch { return null; }
}

// Cria/atualiza todos os recursos do agente (replicas 1), incluindo a saída para a internet
// (egress = adapterConfig do agente: egressMode/egressAllow). Não espera o pod.
export async function applyHermes({ agentId, companyId, anthropicKey, model, egress }) {
  if (!anthropicKey) throw new Error("Hermes Kubernetes: chave Anthropic não configurada.");
  if (/[\r\n]/.test(anthropicKey)) throw new Error("Hermes Kubernetes: a chave Anthropic contém quebra de linha.");
  const name = resourceName(agentId);
  const pc = await paperclipUrl();
  const apiServerKey = (await readApiServerKey(name)) || randomBytes(32).toString("base64url");
  const { mode, rules } = effectiveRules(egress);
  const proxyIp = mode === "open" ? null
    : await ensureProxy({ name, labels: labelsFor(agentId, companyId), selector: selectorFor(agentId), rules });
  await applyObjects(manifests({
    name, agentId, companyId, apiServerKey, anthropicKey, model: str(model) || DEFAULT_MODEL, replicas: 1, pc, mode, proxyIp }));
  if (mode === "open") {
    // Variáveis de proxy postas fora do apply (pelo adapter) não somem com o apply: remove explicitamente.
    if (await envValue(name, "HTTPS_PROXY")) await unsetEnv(name, ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "NO_PROXY", "no_proxy"]);
    await removeProxy(name);
  } else {
    await pushAllow(name, rules).catch(() => {}); // pod do proxy pode ainda estar subindo: o Secret já tem a lista
  }
  return name;
}

export async function nodePort(name) {
  try {
    const p = (await kubectl(["get", "service", name, "-o", "jsonpath={.spec.ports[0].nodePort}"])).trim();
    return /^\d+$/.test(p) ? p : null;
  } catch { return null; }
}

export async function healthy(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch { return false; }
}

export async function isReady(name) {
  try {
    const r = (await kubectl(["get", "statefulset", name, "-o", "jsonpath={.status.readyReplicas}"])).trim();
    if (r !== "1") return false;
  } catch { return false; }
  const port = await nodePort(name);
  return port ? healthy(port) : false;
}

export async function waitHealthy(port, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await healthy(port)) return true;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

export async function exists(name) {
  try { await kubectl(["get", "statefulset", name, "-o", "name"]); return true; } catch { return false; }
}

export async function scale(name, replicas) {
  await kubectl(["scale", `statefulset/${name}`, `--replicas=${replicas}`]);
}

export async function podCount(agentId) {
  const out = await kubectl(["get", "pods", "-l", agentSelector(agentId), "-o", "name"]);
  return out.split("\n").filter(Boolean).length;
}

export async function envValue(name, key) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`variável inválida: ${key}`);
  try {
    return (await kubectl(["get", "statefulset", name, "-o",
      `jsonpath={.spec.template.spec.containers[0].env[?(@.name=="${key}")].value}`])).trim();
  } catch { return ""; }
}

// pairs: ["CHAVE=valor", ...] numa única mudança (um rollout só).
export async function setEnv(name, pairs) {
  await kubectl(["set", "env", `statefulset/${name}`, "-c", "hermes", ...pairs]);
}

export async function unsetEnv(name, keys) {
  for (const k of keys) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`variável inválida: ${k}`);
  await kubectl(["set", "env", `statefulset/${name}`, "-c", "hermes", ...keys.map((k) => `${k}-`)]);
}

// Fuso horário do agente (Hermes: data no prompt, cron e logs; TZ: comandos como `date` no terminal do agente).
// Vazio = não mexe (o pod fica no relógio do servidor, UTC).
export const TIMEZONE_KEYS = ["HERMES_TIMEZONE", "TZ"];
export function parseTimezone(value) {
  const tz = str(value);
  if (!tz) return "";
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return tz; } catch { return ""; }
}

// Leva o fuso do dashboard ao pod. allowRollout=false (agente executando): fica para depois.
// Devolve { changed, pending, timezone }.
export async function applyTimezone({ name, config, allowRollout = true, log = async () => {} }) {
  const raw = str(config?.timezone);
  const wanted = parseTimezone(raw);
  if (raw && !wanted) {
    await log(`[hermes-kubernetes] fuso horário inválido ignorado: ${raw}\n`);
    return { changed: false, pending: false, timezone: "" };
  }
  const current = await envValue(name, "HERMES_TIMEZONE");
  if (current === wanted) return { changed: false, pending: false, timezone: wanted };
  if (!allowRollout) return { changed: false, pending: true, timezone: wanted };
  await log(`[hermes-kubernetes] fuso horário: ${wanted || "servidor (UTC)"}; reiniciando o pod\n`);
  if (wanted) await setEnv(name, TIMEZONE_KEYS.map((k) => `${k}=${wanted}`));
  else await unsetEnv(name, TIMEZONE_KEYS);
  await kubectl(["rollout", "status", `statefulset/${name}`, "--timeout=240s"]);
  return { changed: true, pending: false, timezone: wanted };
}

export async function currentModel(name) { return envValue(name, "HERMES_MODEL"); }

// Pods created by older versions reserve 250m CPU: bring them to CPU_REQUEST (one restart).
export async function applyCpuRequest({ name, allowRollout = true, log = async () => {} }) {
  let current = "";
  try {
    current = (await kubectl(["get", "statefulset", name, "-o",
      "jsonpath={.spec.template.spec.containers[?(@.name==\"hermes\")].resources.requests.cpu}"])).trim();
  } catch { return { changed: false, pending: false }; }
  if (current === CPU_REQUEST) return { changed: false, pending: false };
  if (!allowRollout) return { changed: false, pending: true };
  await log(`[hermes-kubernetes] reserva de CPU ${current || "(nenhuma)"} -> ${CPU_REQUEST}; reiniciando o pod\n`);
  await kubectl(["patch", "statefulset", name, "--type", "strategic", "-p",
    JSON.stringify({ spec: { template: { spec: { containers: [{ name: "hermes", resources: { requests: { cpu: CPU_REQUEST } } }] } } } })]);
  await kubectl(["rollout", "status", `statefulset/${name}`, "--timeout=240s"]);
  return { changed: true, pending: false };
}

export async function setModel(name, model) { await setEnv(name, [`HERMES_MODEL=${model}`]); }

export async function deleteAll(agentId) {
  await kubectl(["delete", "statefulset,service,secret,networkpolicy,persistentvolumeclaim",
    "-l", agentSelector(agentId), "--wait=false", "--ignore-not-found"]);
}

export async function remaining(agentId) {
  const out = await kubectl(["get", "statefulset,service,secret,networkpolicy,persistentvolumeclaim,pods",
    "-l", agentSelector(agentId), "-o", "name"]);
  return out.split("\n").filter(Boolean).length;
}
