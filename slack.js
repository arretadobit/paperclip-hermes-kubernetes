// Conversa pelo Slack (Socket Mode do próprio Hermes): o pod abre a conexão com o Slack, nada é
// exposto na rede de casa. Configuração no dashboard (Harness/Runtime):
//   slackEnabled        liga/desliga
//   slackAllowedUsers   Member IDs que podem falar com o agente (sem isso o Hermes não responde ninguém)
//   slackHomeChannel    canal (ID Cxxxx) para avisos que o agente manda sozinho (opcional)
//   slackFreeChannels   canais (IDs Cxxxx) onde o agente lê tudo, sem precisar de @menção (opcional)
// Os tokens (SLACK_BOT_TOKEN xoxb-, SLACK_APP_TOKEN xapp-) ficam em Secrets & variables do agente:
// o Paperclip só os entrega ao adapter numa execução, que os grava no Secret <nome>-slack do k3s.
// Usado pelo adapter (index.js, com os tokens) e pelo plugin ao salvar (sem tokens: reaproveita os do Secret).
import { createHash } from "node:crypto";
import { kubectl, str, unsetEnv, applyObjects } from "./k8s.js";

export const SLACK_KEYS = ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "SLACK_ALLOWED_USERS", "SLACK_HOME_CHANNEL",
  "SLACK_FREE_RESPONSE_CHANNELS"];
const ANNOTATION = "hermes-kubernetes.arretadobit.com/slack-checksum";
export const slackSecretName = (name) => `${name}-slack`;

export function slackEnabled(config) {
  const v = config?.slackEnabled;
  return v === true || v === "true" || v === "on";
}

// "U012AB, U034CD" / uma por linha -> "U012AB,U034CD". Ignora o que não parece Member ID.
export function parseUsers(text) {
  const ids = [], invalid = [];
  for (const raw of String(text ?? "").split(/[\s,;]+/)) {
    const s = raw.trim();
    if (!s) continue;
    if (/^[UW][A-Z0-9]{6,}$/.test(s)) { if (!ids.includes(s)) ids.push(s); } else invalid.push(s);
  }
  return { ids, invalid };
}

export function parseChannel(text) {
  const s = str(text);
  return /^[CGD][A-Z0-9]{6,}$/.test(s) ? s : "";
}

// "C012AB, C034CD" / um por linha -> "C012AB,C034CD". Ignora o que não parece ID de canal.
export function parseChannels(text) {
  const ids = [], invalid = [];
  for (const raw of String(text ?? "").split(/[\s,;]+/)) {
    const s = raw.trim();
    if (!s) continue;
    if (parseChannel(s)) { if (!ids.includes(s)) ids.push(s); } else invalid.push(s);
  }
  return { ids, invalid };
}

function tokensFrom(env) {
  const e = env && typeof env === "object" ? env : {};
  const val = (k) => (typeof e[k] === "string" ? e[k] : typeof e[k]?.value === "string" ? e[k].value : "").trim();
  return { bot: val("SLACK_BOT_TOKEN"), app: val("SLACK_APP_TOKEN") };
}

async function readSecret(name) {
  try {
    const out = await kubectl(["get", "secret", slackSecretName(name), "-o", "json"]);
    const s = JSON.parse(out);
    const data = {};
    for (const [k, v] of Object.entries(s.data ?? {})) data[k] = Buffer.from(v, "base64").toString("utf8");
    return { data, checksum: s.metadata?.annotations?.[ANNOTATION] ?? "" };
  } catch { return null; }
}

async function podChecksum(name) {
  try {
    return (await kubectl(["get", "statefulset", name, "-o",
      `jsonpath={.spec.template.metadata.annotations.hermes-kubernetes\\.arretadobit\\.com/slack-checksum}`])).trim();
  } catch { return ""; }
}

async function envNames(name) {
  try {
    return (await kubectl(["get", "statefulset", name, "-o", "jsonpath={.spec.template.spec.containers[0].env[*].name}"]))
      .trim().split(/\s+/).filter(Boolean);
  } catch { return []; }
}

// Estado desejado x atual. tokensEnv: ctx.config.env do adapter (null no plugin).
// allowRollout=false: não reinicia o pod agora (agente executando): fica para a próxima execução.
// Devolve { state: off|missing-tokens|on, changed, pending }.
export async function applySlack({ name, labels, config, tokensEnv = null, allowRollout = true, log = async () => {} }) {
  const current = await readSecret(name);
  const names = await envNames(name);
  const wired = SLACK_KEYS.every((k) => names.includes(k));

  if (!slackEnabled(config)) {
    if (!current && !names.some((k) => SLACK_KEYS.includes(k))) return { state: "off", changed: false, pending: false };
    if (!allowRollout) return { state: "off", changed: false, pending: true };
    await log("[hermes-kubernetes] Slack desligado: removendo a conexão; reiniciando o pod\n");
    const present = SLACK_KEYS.filter((k) => names.includes(k));
    if (present.length) {
      await unsetEnv(name, present);
      await kubectl(["rollout", "status", `statefulset/${name}`, "--timeout=240s"]);
    }
    await kubectl(["delete", "secret", slackSecretName(name), "--ignore-not-found", "--wait=false"]);
    return { state: "off", changed: true, pending: false };
  }

  const given = tokensFrom(tokensEnv);
  const bot = given.bot || current?.data.SLACK_BOT_TOKEN || "";
  const app = given.app || current?.data.SLACK_APP_TOKEN || "";
  if (!bot || !app) return { state: "missing-tokens", changed: false, pending: false };
  if (!/^xoxb-/.test(bot) || !/^xapp-/.test(app)) {
    throw new Error("Hermes Kubernetes: SLACK_BOT_TOKEN precisa começar com xoxb- e SLACK_APP_TOKEN com xapp- (Secrets & variables do agente).");
  }
  const desired = {
    SLACK_BOT_TOKEN: bot,
    SLACK_APP_TOKEN: app,
    SLACK_ALLOWED_USERS: parseUsers(config?.slackAllowedUsers).ids.join(","),
    SLACK_HOME_CHANNEL: parseChannel(config?.slackHomeChannel),
    SLACK_FREE_RESPONSE_CHANNELS: parseChannels(config?.slackFreeChannels).ids.join(","),
  };
  const checksum = createHash("sha256").update(JSON.stringify(SLACK_KEYS.map((k) => desired[k]))).digest("hex").slice(0, 16);
  const inPod = await podChecksum(name);
  if (current?.checksum === checksum && wired && inPod === checksum) return { state: "on", changed: false, pending: false };

  // O Secret pode mudar a qualquer hora (o pod só lê ao reiniciar).
  if (current?.checksum !== checksum) {
    await applyObjects({
      apiVersion: "v1", kind: "Secret", type: "Opaque",
      metadata: { name: slackSecretName(name), labels: { ...labels, "app.kubernetes.io/component": "slack" },
        annotations: { [ANNOTATION]: checksum } },
      stringData: desired,
    });
  }
  if (!allowRollout) return { state: "on", changed: true, pending: true };
  await log("[hermes-kubernetes] Slack: aplicando tokens/usuários no pod; reiniciando o pod\n");
  if (!wired) await kubectl(["set", "env", `statefulset/${name}`, "-c", "hermes", `--from=secret/${slackSecretName(name)}`]);
  await kubectl(["patch", "statefulset", name, "--type", "merge", "-p",
    JSON.stringify({ spec: { template: { metadata: { annotations: { [ANNOTATION]: checksum } } } } })]);
  await kubectl(["rollout", "status", `statefulset/${name}`, "--timeout=240s"]);
  return { state: "on", changed: true, pending: false };
}

// Para a aba Slack: estado sem expor tokens.
export async function slackStatus(name, config, podExec) {
  const enabled = slackEnabled(config);
  const current = await readSecret(name);
  const names = await envNames(name);
  const wired = SLACK_KEYS.every((k) => names.includes(k));
  const inPod = await podChecksum(name);
  const users = parseUsers(config?.slackAllowedUsers);
  const channel = parseChannel(config?.slackHomeChannel);
  const free = parseChannels(config?.slackFreeChannels);
  let log = [];
  if (wired) {
    try {
      const out = await podExec(name, "grep -h '\\[Slack\\]' /opt/data/logs/gateway.log /opt/data/logs/errors.log 2>/dev/null | tail -n 40");
      log = out.split("\n").filter(Boolean).map((l) => l.replace(/xox[abpr]-[A-Za-z0-9-]+|xapp-[A-Za-z0-9-]+/g, "[token]")).reverse();
    } catch { /* pod reiniciando */ }
  }
  const connected = log.find((l) => /Socket Mode connected|Connection failed|disconnect/i.test(l)) ?? "";
  return {
    enabled, hasTokens: Boolean(current?.data.SLACK_BOT_TOKEN && current?.data.SLACK_APP_TOKEN),
    wired, inSync: Boolean(current) && current.checksum === inPod && wired,
    users: users.ids, invalidUsers: users.invalid, homeChannel: channel,
    homeChannelInvalid: Boolean(str(config?.slackHomeChannel)) && !channel,
    freeChannels: free.ids, invalidFreeChannels: free.invalid,
    connected: /Socket Mode connected/i.test(connected), lastStatus: connected, log,
  };
}
