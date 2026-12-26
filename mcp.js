// MCP servers (HTTP) for the agent, set in the dashboard (Harness/Runtime):
//   mcpServers  one server per line: <name> <url> [TOKEN_VARIABLE] [include=tool1,tool2 | exclude=tool1,tool2]
//               TOKEN_VARIABLE names a variable in the agent's Secrets & variables; it is sent as
//               "Authorization: Bearer <value>". include/exclude limit which tools of the server the agent sees.
// The servers go into Hermes's managed scope (HERMES_MANAGED_DIR): a read-only Secret volume that
// overrides config.yaml, so the agent itself cannot add, change or drop them.
// Tokens only reach the adapter during a run (resolved by Paperclip); on save in the dashboard the plugin
// reuses the ones already stored in the Secret <name>-mcp.
// Used by the adapter (index.js, with tokens) and by the plugin on save (without tokens).
import { createHash } from "node:crypto";
import { kubectl, str, applyObjects } from "./k8s.js";

export const MANAGED_DIR = "/etc/hermes-managed";
const VOLUME = "mcp-managed";
const ANNOTATION = "hermes-kubernetes.arretadobit.com/mcp-checksum";
export const mcpSecretName = (name) => `${name}-mcp`;

const NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const VAR = /^[A-Z_][A-Z0-9_]{0,63}$/;
const TOOL = /^[A-Za-z0-9_.*-]{1,80}$/;

// Speech-to-text server from the dashboard: "<url> <model> [language]" -> { url, host, port, model, language }.
// An OpenAI-compatible transcription API (e.g. Speaches) that Hermes calls for voice messages.
// null = not set; { invalid } = the text could not be read.
const MODEL = /^[A-Za-z0-9_.\/:-]{1,120}$/;
const LANG = /^[a-z]{2,3}$/;
export function parseStt(text) {
  const raw = String(text ?? "").replace(/#.*/, "").trim();
  if (!raw) return null;
  const [url, model, language, ...rest] = raw.split(/\s+/);
  let u = null;
  try { u = new URL(url); } catch { /* invalid below */ }
  const okUrl = u && (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password;
  if (!okUrl || !MODEL.test(model ?? "") || (language && !LANG.test(language)) || rest.length) return { invalid: raw };
  return { url: u.href.replace(/\/$/, ""), host: u.hostname.toLowerCase(),
    port: Number(u.port || (u.protocol === "https:" ? 443 : 80)), model, language: language ?? "" };
}

// Toolsets the agent must not have, from the dashboard: names separated by commas, spaces or lines
// (e.g. "web, search, browser, delegation"). They go into agent.disabled_toolsets in the managed scope,
// so the agent cannot turn them back on. -> { list, invalid }.
const TOOLSET = /^[a-z][a-z0-9_-]{0,40}$/;
export function parseToolsets(text) {
  const list = [], invalid = [];
  for (const t of String(text ?? "").replace(/#.*/g, "").split(/[\s,]+/).filter(Boolean)) {
    if (!TOOLSET.test(t)) invalid.push(t);
    else if (!list.includes(t)) list.push(t);
  }
  return { list, invalid };
}

// Text from the dashboard -> [{ name, url, host, port, tokenVar, filter }], plus the lines that were ignored.
export function parseMcp(text) {
  const servers = [], invalid = [];
  for (const line of String(text ?? "").split("\n")) {
    const raw = line.replace(/#.*/, "").trim();
    if (!raw) continue;
    const [name, url, ...rest] = raw.split(/\s+/);
    let u = null;
    try { u = new URL(url); } catch { /* invalid below */ }
    const okUrl = u && (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password;
    if (!NAME.test(name ?? "") || !okUrl || servers.some((s) => s.name === name)) { invalid.push(raw); continue; }
    let tokenVar = "", filter = null, bad = false;
    for (const part of rest) {
      const m = part.match(/^(include|exclude)=(.+)$/);
      if (m) {
        const tools = m[2].split(",").map((t) => t.trim()).filter(Boolean);
        if (filter || !tools.length || !tools.every((t) => TOOL.test(t))) bad = true;
        else filter = { [m[1]]: tools };
      } else if (VAR.test(part) && !tokenVar) tokenVar = part;
      else bad = true;
    }
    if (bad) { invalid.push(raw); continue; }
    servers.push({ name, url: u.href, host: u.hostname.toLowerCase(), port: Number(u.port || (u.protocol === "https:" ? 443 : 80)),
      tokenVar, filter });
  }
  return { servers, invalid };
}

function tokenFrom(env, key) {
  const e = env && typeof env === "object" ? env : {};
  const v = e[key];
  return (typeof v === "string" ? v : typeof v?.value === "string" ? v.value : "").trim();
}

async function readSecret(name) {
  try {
    const s = JSON.parse(await kubectl(["get", "secret", mcpSecretName(name), "-o", "json"]));
    const doc = JSON.parse(Buffer.from(s.data?.["config.yaml"] ?? "", "base64").toString("utf8") || "{}");
    return { servers: doc.mcp_servers ?? {}, checksum: s.metadata?.annotations?.[ANNOTATION] ?? "" };
  } catch { return null; }
}

async function podChecksum(name) {
  try {
    return (await kubectl(["get", "statefulset", name, "-o",
      `jsonpath={.spec.template.metadata.annotations.hermes-kubernetes\\.arretadobit\\.com/mcp-checksum}`])).trim();
  } catch { return ""; }
}

async function wiredIn(name) {
  try {
    const v = (await kubectl(["get", "statefulset", name, "-o", "jsonpath={.spec.template.spec.volumes[*].name}"])).trim();
    return v.split(/\s+/).includes(VOLUME);
  } catch { return false; }
}

function patchSet(name, body) {
  return kubectl(["patch", "statefulset", name, "--type", "strategic", "-p", JSON.stringify(body)]);
}

// Desired state x current. tokensEnv: ctx.config.env in the adapter (null in the plugin).
// allowRollout=false: do not restart the pod now (agent running): left for the next run.
// Returns { state: off|on, servers: [names], missing: [names without token], changed, pending }.
export async function applyMcp({ name, labels, config, tokensEnv = null, allowRollout = true, log = async () => {} }) {
  const { servers, invalid } = parseMcp(config?.mcpServers);
  if (invalid.length) await log(`[hermes-kubernetes] MCP: linhas ignoradas (formato inválido): ${invalid.length}\n`);
  let stt = parseStt(config?.sttServer);
  if (stt?.invalid) { await log("[hermes-kubernetes] Transcrição: formato inválido (use: url modelo [idioma]); fica de fora\n"); stt = null; }
  const toolsets = parseToolsets(config?.disabledToolsets);
  if (toolsets.invalid.length) await log(`[hermes-kubernetes] Ferramentas desligadas: nomes ignorados (formato inválido): ${toolsets.invalid.join(", ")}\n`);
  const current = await readSecret(name);
  const wired = await wiredIn(name);

  if (!servers.length && !stt && !toolsets.list.length) {
    if (!current && !wired) return { state: "off", servers: [], missing: [], changed: false, pending: false };
    if (!allowRollout) return { state: "off", servers: [], missing: [], changed: false, pending: true };
    await log("[hermes-kubernetes] MCP: nenhum servidor, transcrição ou ferramenta desligada; removendo; reiniciando o pod\n");
    if (wired) {
      await patchSet(name, { spec: { template: { spec: {
        volumes: [{ name: VOLUME, $patch: "delete" }],
        containers: [{ name: "hermes", volumeMounts: [{ mountPath: MANAGED_DIR, $patch: "delete" }],
          env: [{ name: "HERMES_MANAGED_DIR", $patch: "delete" }] }],
      } } } });
      await kubectl(["rollout", "status", `statefulset/${name}`, "--timeout=240s"]);
    }
    await kubectl(["delete", "secret", mcpSecretName(name), "--ignore-not-found", "--wait=false"]);
    return { state: "off", servers: [], missing: [], changed: true, pending: false };
  }

  const doc = { mcp_servers: {} }, missing = [];
  for (const s of servers) {
    const entry = { url: s.url };
    if (s.tokenVar) {
      const given = tokenFrom(tokensEnv, s.tokenVar);
      const stored = current?.servers?.[s.name]?.url === s.url ? str(current.servers[s.name]?.headers?.Authorization) : "";
      if (given && /[\r\n]/.test(given)) throw new Error(`Hermes Kubernetes: ${s.tokenVar} contém quebra de linha.`);
      const auth = given ? `Bearer ${given}` : stored;
      if (!auth) { missing.push(s.name); continue; }
      entry.headers = { Authorization: auth };
    }
    if (s.filter) entry.tools = s.filter;
    doc.mcp_servers[s.name] = entry;
  }
  // Voice messages: Hermes' OpenAI provider pointed at this server. The key is a placeholder (the server
  // is reached inside the cluster); being managed, the agent cannot switch to another provider.
  if (stt) {
    doc.stt = { enabled: true, provider: "openai", openai: { base_url: stt.url, api_key: "local", model: stt.model } };
    if (stt.language) doc.stt.language = stt.language;
  }
  // Toolsets switched off for this agent (web search, browser, subagents...): managed, so pinned.
  if (toolsets.list.length) doc.agent = { disabled_toolsets: toolsets.list };
  for (const m of missing) {
    await log(`[hermes-kubernetes] MCP: servidor ${m} sem token (${servers.find((s) => s.name === m).tokenVar} em Secrets & variables do agente); fica de fora\n`);
  }
  // JSON is valid YAML: Hermes reads it as its managed config.yaml.
  const body = JSON.stringify(doc, null, 2);
  const checksum = createHash("sha256").update(body).digest("hex").slice(0, 16);
  const inPod = await podChecksum(name);
  const names = [...Object.keys(doc.mcp_servers), ...(stt ? ["transcrição"] : []),
    ...(toolsets.list.length ? [`ferramentas desligadas (${toolsets.list.join(", ")})`] : [])];
  if (current?.checksum === checksum && wired && inPod === checksum) return { state: "on", servers: names, missing, changed: false, pending: false };

  if (current?.checksum !== checksum) {
    await applyObjects({
      apiVersion: "v1", kind: "Secret", type: "Opaque",
      metadata: { name: mcpSecretName(name), labels: { ...labels, "app.kubernetes.io/component": "mcp" },
        annotations: { [ANNOTATION]: checksum } },
      stringData: { "config.yaml": `${body}\n` },
    });
  }
  if (!allowRollout) return { state: "on", servers: names, missing, changed: true, pending: true };
  await log(`[hermes-kubernetes] MCP: aplicando ${names.join(", ") || "nenhum servidor"} no pod; reiniciando o pod\n`);
  await patchSet(name, { spec: { template: {
    metadata: { annotations: { [ANNOTATION]: checksum } },
    spec: {
      volumes: [{ name: VOLUME, secret: { secretName: mcpSecretName(name), defaultMode: 0o444 } }],
      containers: [{ name: "hermes",
        volumeMounts: [{ name: VOLUME, mountPath: MANAGED_DIR, readOnly: true }],
        env: [{ name: "HERMES_MANAGED_DIR", value: MANAGED_DIR }] }],
    },
  } } });
  await kubectl(["rollout", "status", `statefulset/${name}`, "--timeout=240s"]);
  return { state: "on", servers: names, missing, changed: true, pending: false };
}
