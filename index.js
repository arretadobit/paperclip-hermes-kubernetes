// Hermes Kubernetes — adapter. O pod persistente do agente é criado/pausado/removido pelo
// plugin "Hermes Kubernetes" (ciclo de vida do agente). Aqui só encontramos o pod,
// sincronizamos os arquivos nativos do Hermes (SOUL.md, HERMES.md, USER.md inicial),
// entregamos o token da execução, delegamos ao Hermes Gateway oficial e, no fim,
// relatamos o que o próprio Hermes mudou na memória e nas skills.
import { createHermesGatewayServerAdapter } from "@paperclipai/hermes-paperclip-adapter";
import {
  NAMESPACE, paperclipUrl, DEFAULT_MODEL, str, kubectl, resourceName, readApiServerKey, nodePort,
  waitHealthy, exists, applyHermes, currentModel, setModel, envValue, setEnv, applyTimezone, applyCpuRequest,
  MODELS, HERMES_HOME, WORKSPACE, labelsFor, selectorFor,
} from "./k8s.js";
import { applyEgress } from "./egress.js";
import { applySlack } from "./slack.js";
import { applyMcp } from "./mcp.js";
import { applyPodEnv } from "./podenv.js";
import {
  FILES, SKILLS_DIR, ENTRY_DELIMITER, podExec, historyCommit, listPodSkills, syncFiles,
} from "./pod-files.js";

export const type = "hermes_kubernetes";
export const label = "Hermes Kubernetes";
export const models = MODELS;
const TOKEN_DIR = `${HERMES_HOME}/home/.paperclip/runs`;


export const agentConfigurationDoc = `# hermes_kubernetes
Hermes Agent (Nous Research) num pod persistente por agente no k3s (namespace ${NAMESPACE}).
O plugin "Hermes Kubernetes" cria o pod ao finalizar o setup do agente, para ao pausar,
religa ao retomar e remove ao terminar. A chave do modelo fica nas configurações do plugin.
Campos: model, sessionKeyStrategy, timeoutSec, instructions (prompt extra por execução),
soul (SOUL.md), workspaceRules (HERMES.md em ${WORKSPACE}), userSeed (USER.md inicial),
reportChanges (avisar quando o Hermes mudar memória, perfil ou skills),
timezone (fuso horário IANA do agente, ex.: America/Sao_Paulo),
egressMode (open | allowlist | blocked) e egressAllow (um host por linha) para a saída à internet,
slackEnabled (on | off), slackAllowedUsers (Member IDs), slackHomeChannel (canal de avisos) e slackFreeChannels
(canais sem precisar de @menção) para conversar pelo Slack;
os tokens SLACK_BOT_TOKEN (xoxb-) e SLACK_APP_TOKEN (xapp-) ficam em Secrets & variables do agente.
mcpServers: servidores MCP (HTTP), um por linha: <nome> <url> [VARIAVEL_DO_TOKEN] [include=a,b | exclude=a,b];
ficam na camada gerenciada do Hermes (o agente não consegue mudar) e o token vai como Authorization: Bearer.
sttServer: servidor de transcrição de áudio compatível com a API da OpenAI: <url> <modelo> [idioma];
também vai para a camada gerenciada (o agente não troca de provedor).
disabledToolsets: conjuntos de ferramentas do Hermes que o agente não tem (ex.: web, search, browser, delegation);
camada gerenciada (o agente não religa).
Ao salvar o agente no dashboard, o plugin já grava SOUL.md/HERMES.md e aplica a rede no pod (se estiver rodando).
Histórico: a cada execução o estado de SOUL.md, HERMES.md, memories/ e skills/ é versionado em git
dentro do pod (${HERMES_HOME}/.paperclip-history) e aparece na aba "Hermes" do agente.`;

const gateway = createHermesGatewayServerAdapter();

async function resolveTarget(ctx, log) {
  const config = ctx.config ?? {};
  const name = resourceName(ctx.agent.id);
  // Compatibilidade: agentes antigos com a chave no próprio agente (v0.1/v0.2).
  if (str(config.anthropicApiKey) && !(await exists(name))) {
    await log(`[hermes-kubernetes] criando pod ${name} (chave do agente)\n`);
    await applyHermes({ agentId: ctx.agent.id, companyId: ctx.agent.companyId, anthropicKey: str(config.anthropicApiKey), model: config.model });
    await kubectl(["rollout", "status", `statefulset/${name}`, "--timeout=240s"]);
  }
  if (!(await exists(name))) {
    throw new Error(`Hermes Kubernetes: o pod do agente (${NAMESPACE}/${name}) não existe. Verifique o plugin "Hermes Kubernetes" e pause/retome o agente para recriá-lo.`);
  }
  // Pods criados antes da v0.5.0 não têm a pasta de trabalho fixa: sem ela o Hermes não acha o HERMES.md.
  const changes = [];
  if ((await envValue(name, "TERMINAL_CWD")) !== WORKSPACE) changes.push(`TERMINAL_CWD=${WORKSPACE}`);
  const wanted = str(config.model);
  if (wanted && wanted !== (await currentModel(name))) changes.push(`HERMES_MODEL=${wanted}`);
  if (changes.length) {
    await log(`[hermes-kubernetes] atualizando o pod: ${changes.join(", ")}\n`);
    await setEnv(name, changes);
    await kubectl(["rollout", "status", `statefulset/${name}`, "--timeout=240s"]);
  }
  await applyTimezone({ name, config, log });
  await applyCpuRequest({ name, log });
  // Saída para a internet do jeito que está no dashboard (pode reiniciar o pod se o modo mudou).
  await applyEgress({ name, labels: labelsFor(ctx.agent.id, ctx.agent.companyId), selector: selectorFor(ctx.agent.id), config, log });
  // Conversa pelo Slack: os tokens só chegam aqui (Secrets & variables do agente, resolvidos pelo Paperclip na execução).
  const chat = await applySlack({ name, labels: labelsFor(ctx.agent.id, ctx.agent.companyId), config, tokensEnv: config.env, log });
  if (chat.state === "missing-tokens") await log("[hermes-kubernetes] Slack ligado, mas faltam SLACK_BOT_TOKEN/SLACK_APP_TOKEN em Secrets & variables do agente\n");
  // Servidores MCP: o token (variável indicada em cada linha) também só chega aqui, na execução.
  await applyMcp({ name, labels: labelsFor(ctx.agent.id, ctx.agent.companyId), config, tokensEnv: config.env, log });
  // Variáveis extras no pod (podEnv): os valores também só chegam aqui, na execução.
  await applyPodEnv({ name, labels: labelsFor(ctx.agent.id, ctx.agent.companyId), config, valuesEnv: config.env, log });
  const port = await nodePort(name);
  const apiKey = await readApiServerKey(name);
  if (!port || !apiKey) throw new Error(`Hermes Kubernetes: Service/Secret do pod ${name} ausente.`);
  if (!(await waitHealthy(port, 180_000))) {
    throw new Error(`Hermes Kubernetes: pod ${name} não respondeu /health (o agente está pausado?).`);
  }
  await log(`[hermes-kubernetes] pod ${name} pronto em 127.0.0.1:${port}\n`);
  return { name, apiBaseUrl: `http://127.0.0.1:${port}`, apiKey, paperclipUrl: (await paperclipUrl()).url };
}

function apiInstructions(runId, tokenFile, baseUrl) {
  return [
    "Paperclip API access for this run:",
    `- Base URL: ${baseUrl}/api`,
    `- Auth: run-scoped token in the file ${tokenFile}. Use it only via the shell, e.g.`,
    `  curl -s -H "Authorization: Bearer $(cat ${tokenFile})" -H "X-Paperclip-Run-Id: ${runId}" -H "Content-Type: application/json" ...`,
    "  Never print, echo or paste the token itself.",
    "- Post a comment: POST /api/issues/{issueId}/comments with {\"body\": \"...\"}",
    "- Set the final disposition: PATCH /api/issues/{issueId} with {\"status\": \"done\"} (or \"blocked\" with a comment explaining why).",
    "- When the task is finished, set the issue status to done before ending the run.",
  ].join("\n");
}

function gatewayConfig(config, target, extra) {
  const base = str(config.instructions) || "Follow the Paperclip wake instructions exactly. Do not expose secrets in logs, comments, or final output.";
  return {
    apiBaseUrl: target.apiBaseUrl,
    apiKey: target.apiKey,
    paperclipApiUrl: target.paperclipUrl,
    sessionKeyStrategy: str(config.sessionKeyStrategy) || "issue",
    ...(config.timeoutSec ? { timeoutSec: config.timeoutSec } : {}),
    instructions: extra ? `${base}\n\n${extra}` : base,
  };
}

// Foto dos arquivos que o Hermes pode mudar sozinho: conteúdo dos .md e hash de cada SKILL.md.
async function snapshot(name) {
  const files = [FILES.soul, FILES.project, FILES.memory, FILES.user];
  const script = [
    `for f in ${files.map((f) => `'${f}'`).join(" ")}; do if [ -f "$f" ]; then printf 'F %s ' "$f"; base64 -w0 < "$f"; echo; fi; done`,
    `find '${SKILLS_DIR}' -name SKILL.md -type f -exec sha256sum {} + 2>/dev/null | sed 's/^/S /' || true`,
  ].join("\n");
  const out = await podExec(name, script);
  const snap = { files: {}, skills: {} };
  for (const line of out.split("\n")) {
    if (line.startsWith("F ")) {
      const [, path, b64 = ""] = line.split(" ");
      snap.files[path] = Buffer.from(b64, "base64").toString("utf8");
    } else if (line.startsWith("S ")) {
      const m = line.match(/^S ([0-9a-f]{64}) {1,2}(.+)$/);
      if (m) snap.skills[m[2].slice(SKILLS_DIR.length + 1).replace(/\/SKILL\.md$/, "")] = m[1];
    }
  }
  return snap;
}

function entries(text) {
  return (text ?? "").split(ENTRY_DELIMITER).map((e) => e.trim()).filter(Boolean);
}
function clip(s, n = 280) { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n)}…` : t; }

function describeChanges(before, after, config) {
  const lines = [];
  for (const [label, path] of [["MEMORY.md (anotações do Hermes)", FILES.memory], ["USER.md (perfil)", FILES.user]]) {
    const a = entries(before.files[path]), b = entries(after.files[path]);
    const added = b.filter((e) => !a.includes(e)), removed = a.filter((e) => !b.includes(e));
    if (!added.length && !removed.length) continue;
    lines.push(`**${label}**`);
    for (const e of added) lines.push(`- \`+\` ${clip(e)}`);
    for (const e of removed) lines.push(`- \`−\` ${clip(e)}`);
  }
  for (const [label, path, managed] of [["SOUL.md", FILES.soul, str(config.soul)], ["HERMES.md", FILES.project, str(config.workspaceRules)]]) {
    if ((before.files[path] ?? "") !== (after.files[path] ?? "")) {
      lines.push(`**${label}** alterado pelo Hermes${managed ? " (o dashboard manda: volta ao texto do dashboard na próxima execução)" : ""}`);
    }
  }
  const skillLines = [];
  for (const [skill, hash] of Object.entries(after.skills)) {
    if (!(skill in before.skills)) skillLines.push(`- nova: \`${skill}\``);
    else if (before.skills[skill] !== hash) skillLines.push(`- alterada: \`${skill}\``);
  }
  for (const skill of Object.keys(before.skills)) if (!(skill in after.skills)) skillLines.push(`- removida: \`${skill}\``);
  if (skillLines.length) lines.push("**Skills**", ...skillLines);
  return lines;
}

async function postComment(ctx, baseUrl, issueId, body, log) {
  try {
    const r = await fetch(`${baseUrl}/api/issues/${encodeURIComponent(issueId)}/comments`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${ctx.authToken}`, "X-Paperclip-Run-Id": String(ctx.runId), "Content-Type": "application/json" },
      body: JSON.stringify({ body }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) await log(`[hermes-kubernetes] aviso: comentário de mudanças recusado (HTTP ${r.status})\n`);
  } catch (e) {
    await log(`[hermes-kubernetes] aviso: não consegui comentar as mudanças: ${e.message}\n`);
  }
}

async function reportChanges(ctx, target, before, log) {
  const config = ctx.config ?? {};
  if (str(config.reportChanges) === "off" || !before) return;
  let after;
  try { after = await snapshot(target.name); } catch (e) {
    await log(`[hermes-kubernetes] aviso: não consegui ler os arquivos do Hermes após a execução: ${e.message}\n`);
    return;
  }
  const lines = describeChanges(before, after, config);
  if (!lines.length) return;
  const body = ["Hermes atualizou os próprios arquivos nesta execução:", "", ...lines].join("\n");
  await log(`[hermes-kubernetes] ${body}\n`);
  const issueId = str(ctx.context?.taskId) || str(ctx.context?.issueId);
  if (issueId && ctx.authToken) await postComment(ctx, target.paperclipUrl, issueId, body, log);
}

// Rótulo legível da execução para o histórico: "CAS-22 · título (run abc123)".
async function describeRun(ctx) {
  const run = `run ${String(ctx.runId ?? "").slice(0, 8)}`;
  const issueId = str(ctx.context?.taskId) || str(ctx.context?.issueId);
  if (!issueId || !ctx.authToken) return run;
  try {
    const base = (await paperclipUrl()).url;
    const r = await fetch(`${base}/api/issues/${encodeURIComponent(issueId)}`, {
      headers: { "Authorization": `Bearer ${ctx.authToken}`, "X-Paperclip-Run-Id": String(ctx.runId) },
      signal: AbortSignal.timeout(5_000),
    });
    if (!r.ok) return run;
    const i = await r.json();
    const full = str(i.title).replace(/\s+/g, " ");
    const title = full.length > 80 ? `${full.slice(0, 80).replace(/\s+\S*$/, "")}…` : full;
    return `${i.identifier ?? "tarefa"}${title ? ` · ${title}` : ""} (${run})`;
  } catch { return run; }
}

async function recordHistory(name, author, message, log) {
  try {
    const hash = await historyCommit(name, author, message);
    if (hash) await log(`[hermes-kubernetes] histórico: ${hash} ${author} — ${message}\n`);
  } catch (e) {
    await log(`[hermes-kubernetes] aviso: não consegui gravar o histórico: ${e.message}\n`);
  }
}

export async function execute(ctx) {
  const log = async (msg) => { try { await ctx.onLog?.("stdout", msg); } catch { /* ignore */ } };
  const config = ctx.config ?? {};
  const target = await resolveTarget(ctx, log);
  const runLabel = await describeRun(ctx);
  await recordHistory(target.name, "Hermes", `Mudanças fora das execuções do Paperclip (antes de ${runLabel})`, log);
  await syncFiles(target.name, config, log);
  await recordHistory(target.name, "Paperclip", `Dashboard: SOUL.md / HERMES.md / USER.md inicial (antes de ${runLabel})`, log);
  let before = null;
  if (str(config.reportChanges) !== "off") {
    try { before = await snapshot(target.name); } catch (e) {
      await log(`[hermes-kubernetes] aviso: não consegui ler os arquivos do Hermes antes da execução: ${e.message}\n`);
    }
  }
  const safeRun = String(ctx.runId).replace(/[^A-Za-z0-9-]/g, "");
  const tokenFile = `${TOKEN_DIR}/${safeRun}.token`;
  let extra = null;
  if (ctx.authToken) {
    await podExec(target.name, `umask 077 && mkdir -p ${TOKEN_DIR} && cat > ${tokenFile}`, ctx.authToken);
    extra = apiInstructions(safeRun, tokenFile, target.paperclipUrl);
    await log("[hermes-kubernetes] token da execução entregue ao pod (arquivo 600, removido ao final)\n");
  } else {
    await log("[hermes-kubernetes] aviso: sem token de execução; o Hermes não poderá atualizar a tarefa\n");
  }
  try {
    return await gateway.execute({ ...ctx, config: gatewayConfig(config, target, extra) });
  } finally {
    await reportChanges(ctx, target, before, log);
    await recordHistory(target.name, "Hermes", `Execução ${runLabel}`, log);
    if (ctx.authToken) {
      try { await podExec(target.name, `rm -f ${tokenFile}`); } catch { /* best effort */ }
    }
  }
}

export async function listSkills(ctx) {
  const snapshot = { adapterType: type, supported: true, mode: "persistent", desiredSkills: [], entries: [], warnings: [] };
  const name = resourceName(ctx.agentId);
  try {
    if (!(await exists(name))) throw new Error("pod ausente");
    const skills = await listPodSkills(name);
    for (const sk of skills) {
      snapshot.desiredSkills.push(sk.key);
      snapshot.entries.push({
        key: sk.key, runtimeName: sk.name, desired: true, managed: false, state: "installed",
        origin: sk.bundled ? "external_unknown" : "user_installed",
        originLabel: sk.bundled ? "Hermes (de fábrica)" : "Criada pelo Hermes",
        locationLabel: `skills/${sk.path}`, readOnly: true,
        sourcePath: `${SKILLS_DIR}/${sk.path}/SKILL.md`, targetPath: null, detail: sk.description || null,
      });
    }
  } catch (e) {
    snapshot.warnings.push(`Não consegui ler as skills do pod (agente pausado?): ${e.message}`);
  }
  return snapshot;
}

export async function syncSkills(ctx) { return listSkills(ctx); }

export async function testEnvironment(ctx) {
  const checks = [];
  try {
    const can = (await kubectl(["auth", "can-i", "create", "statefulsets.apps"])).trim();
    checks.push(can === "yes"
      ? { code: "hermes_kubernetes_k8s_ok", level: "info", message: `Acesso ao Kubernetes ok (namespace ${NAMESPACE}).` }
      : { code: "hermes_kubernetes_k8s_denied", level: "error", message: `Sem permissão no namespace ${NAMESPACE}.` });
  } catch (e) {
    checks.push({ code: "hermes_kubernetes_k8s_error", level: "error", message: `Kubernetes inacessível: ${e.message}` });
  }
  const agentId = ctx.agentId;
  if (agentId && (await exists(resourceName(agentId)))) {
    const port = await nodePort(resourceName(agentId));
    checks.push(port && (await waitHealthy(port, 5_000))
      ? { code: "hermes_kubernetes_pod_ready", level: "info", message: "Pod Hermes do agente rodando." }
      : { code: "hermes_kubernetes_pod_not_ready", level: "info", message: "Pod Hermes do agente existe, mas ainda não respondeu." });
  } else {
    checks.push({ code: "hermes_kubernetes_pod_by_plugin", level: "info",
      message: "O pod Hermes é criado pelo plugin Hermes Kubernetes ao finalizar o setup (≈1 min)." });
  }
  const status = checks.some((c) => c.level === "error") ? "fail" : checks.some((c) => c.level === "warn") ? "warn" : "pass";
  return { adapterType: ctx.adapterType ?? type, status, checks, testedAt: new Date().toISOString() };
}

export function getConfigSchema() {
  return { fields: [
    { key: "model", label: "Modelo", type: "select", default: "",
      options: [{ value: "", label: "Padrão do plugin" }, ...MODELS.map((m) => ({ value: m.id, label: m.label }))],
      hint: "Vazio = modelo padrão configurado no plugin Hermes Kubernetes." },
    { key: "sessionKeyStrategy", label: "Session key strategy", type: "select", default: "issue",
      options: [
        { value: "issue", label: "Issue scoped" },
        { value: "agent", label: "Agent scoped" },
        { value: "run", label: "Run scoped" },
        { value: "none", label: "None" },
      ],
      hint: "Issue scoped evita misturar sessões entre tarefas (a memória de longo prazo do Hermes é sempre compartilhada)." },
    { key: "timeoutSec", label: "Timeout seconds", type: "number" },
    { key: "soul", label: "SOUL.md — personalidade (gravada no pod ao salvar)", type: "textarea",
      hint: "Quem o agente é: papel, tom, limites. Primeiro bloco do prompt do Hermes, sempre carregado. Vazio = mantém o SOUL.md atual do pod. Veja o que está valendo na aba Hermes." },
    { key: "workspaceRules", label: "HERMES.md — regras de trabalho (gravadas no pod ao salvar)", type: "textarea",
      hint: `Como trabalhar: arquivos, rotinas, fontes de dados. Fica em ${WORKSPACE}/HERMES.md, carregado em toda sessão. Vazio = mantém o arquivo atual.` },
    { key: "userSeed", label: "USER.md inicial — perfil de quem o agente atende", type: "textarea",
      hint: "Gravado só se o USER.md estiver vazio; depois o próprio Hermes mantém. Separe entradas com uma linha contendo só §. Limite do Hermes: ~1.375 caracteres." },
    { key: "reportChanges", label: "Avisar mudanças na memória e nas skills", type: "select", default: "on",
      options: [{ value: "on", label: "Sim: log da execução + comentário na tarefa" }, { value: "off", label: "Não" }],
      hint: "Compara MEMORY.md, USER.md, SOUL.md, HERMES.md e as skills antes e depois de cada execução." },
    { key: "timezone", label: "Fuso horário do agente", type: "select",
      options: [
        { value: "America/Sao_Paulo", label: "Brasília — GMT-3 (America/Sao_Paulo)" },
        { value: "America/Manaus", label: "Amazonas — GMT-4 (America/Manaus)" },
        { value: "America/Rio_Branco", label: "Acre — GMT-5 (America/Rio_Branco)" },
        { value: "America/Noronha", label: "Fernando de Noronha — GMT-2 (America/Noronha)" },
        { value: "Europe/Lisbon", label: "Lisboa — GMT+0/+1 (Europe/Lisbon)" },
        { value: "America/New_York", label: "Nova York — GMT-5/-4 (America/New_York)" },
        { value: "UTC", label: "UTC — GMT+0" },
      ],
      hint: "Data e hora que o agente enxerga: a data no prompt do Hermes, os horários dos agendamentos (cron) e o comando date. Sem escolha = relógio do servidor (UTC). Trocar reinicia o pod." },
    { key: "egressMode", label: "Acesso à internet", type: "select", default: "open",
      options: [
        { value: "open", label: "Liberado: qualquer site HTTPS" },
        { value: "allowlist", label: "Só a lista abaixo (+ Anthropic)" },
        { value: "blocked", label: "Bloqueado (só Anthropic)" },
      ],
      hint: "Nos modos restritos o pod só sai por um proxy próprio que libera os hosts permitidos e registra as tentativas bloqueadas (aba Hermes → Rede). A Anthropic e o Paperclip ficam sempre liberados. Trocar o modo reinicia o pod." },
    { key: "egressAllow", label: "Hosts permitidos (modo \"Só a lista\")", type: "textarea",
      hint: "Um por linha: sheets.googleapis.com, *.exemplo.com (subdomínios), 192.168.1.50:8080, 10.0.0.0/24. Porta padrão 443. Só HTTPS. Vale na hora ao salvar." },
    { key: "slackEnabled", label: "Conversa pelo Slack", type: "select", default: "off",
      options: [{ value: "off", label: "Desligada" }, { value: "on", label: "Ligada (Socket Mode, nada exposto)" }],
      hint: "Os tokens vão em Secrets & variables do agente: SLACK_BOT_TOKEN (xoxb-…) e SLACK_APP_TOKEN (xapp-…). Eles chegam ao pod na próxima execução do agente; depois disso mudanças aqui valem ao salvar. O Slack é liberado na Rede automaticamente." },
    { key: "slackAllowedUsers", label: "Slack: quem pode falar com o agente", type: "text",
      hint: "Member IDs separados por vírgula (Perfil no Slack → ⋮ → Copiar ID de membro, começa com U). Vazio = o agente não responde ninguém." },
    { key: "slackHomeChannel", label: "Slack: canal de avisos (opcional)", type: "text",
      hint: "ID do canal (começa com C; Detalhes do canal → rodapé) onde o agente manda avisos por conta própria (rotinas). Convide o bot para o canal." },
    { key: "slackFreeChannels", label: "Slack: canais onde não precisa marcar o agente (opcional)", type: "text",
      hint: "IDs de canal separados por vírgula (começam com C). Nesses canais o agente lê e responde toda mensagem de quem pode falar com ele, sem @menção; use canais só do agente. Nos outros canais continua precisando marcar. Vale ao salvar (reinicia o pod)." },
    { key: "mcpServers", label: "Servidores MCP (opcional)", type: "textarea",
      hint: "Um por linha: nome url [VARIAVEL_DO_TOKEN] [include=ferramenta1,ferramenta2 | exclude=...]. Ex.: wiki https://wiki.exemplo.com/_mcp WIKI_API_TOKEN include=search,get_page. A variável fica em Secrets & variables do agente e vai como Authorization: Bearer. O agente não consegue alterar estes servidores. O host é liberado na Rede automaticamente. Vale na próxima execução (reinicia o pod)." },
    { key: "sttServer", label: "Transcrição de áudio (opcional)", type: "text",
      hint: "Servidor de transcrição compatível com a API da OpenAI (ex.: Speaches no próprio cluster): url modelo [idioma]. Ex.: http://speaches.stt.svc:8000/v1 Systran/faster-whisper-small pt. Mensagens de voz do Slack passam a ser transcritas só por ele; o agente não consegue trocar. Libere o acesso do pod a esse endereço (NetworkPolicy); por enquanto só funciona com a Rede aberta. Vale na próxima execução (reinicia o pod)." },
    { key: "disabledToolsets", label: "Ferramentas desligadas (opcional)", type: "text",
      hint: "Conjuntos de ferramentas do Hermes que este agente não tem, separados por vírgula. Ex.: web, search, x_search, browser, delegation (sem busca na web, sem navegador, sem subagentes). Ficam na camada gerenciada: o agente não consegue religar. Vale na próxima execução (reinicia o pod)." },
    { key: "podEnv", label: "Variáveis no pod (opcional)", type: "text",
      hint: "Nomes de variáveis de Secrets & variables do agente que ficam disponíveis no pod o tempo todo (também fora das execuções, ex.: no Slack), separados por vírgula. Ex.: PAPERCLIP_API_KEY, PAPERCLIP_API_URL. Nomes do Slack, do Hermes e de proxy são recusados. Vale na próxima execução (reinicia o pod)." },
    { key: "instructions", label: "Instructions (prompt extra por execução)", type: "textarea",
      hint: "Enviado a cada execução, fora do cache do Hermes. Prefira SOUL.md/HERMES.md; use aqui só a ponte com o Paperclip." },
  ] };
}

export function createServerAdapter() {
  return {
    ...gateway,
    type,
    execute,
    listSkills,
    syncSkills,
    testEnvironment,
    getConfigSchema,
    models,
    agentConfigurationDoc,
    runtimeToolDelivery: "invocation_context",
    supportsLocalAgentJwt: true,
  };
}
