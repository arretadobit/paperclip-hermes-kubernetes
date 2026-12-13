// Hermes Kubernetes — adapter. O pod persistente do agente é criado/pausado/removido pelo
// plugin "Hermes Kubernetes" (ciclo de vida do agente). Aqui só encontramos o pod,
// entregamos o token da execução e delegamos ao Hermes Gateway oficial.
import { createHermesGatewayServerAdapter } from "@paperclipai/hermes-paperclip-adapter";
import {
  NAMESPACE, paperclipUrl, DEFAULT_MODEL, str, kubectl, resourceName, readApiServerKey, nodePort,
  waitHealthy, exists, applyHermes, currentModel, setModel,
  MODELS,
} from "./k8s.js";

export const type = "hermes_kubernetes";
export const label = "Hermes Kubernetes";
export const models = MODELS;
const TOKEN_DIR = "/opt/data/home/.paperclip/runs";

export const agentConfigurationDoc = `# hermes_kubernetes
Hermes Agent (Nous Research) num pod persistente por agente no k3s (namespace ${NAMESPACE}).
O plugin "Hermes Kubernetes" cria o pod ao finalizar o setup do agente, para ao pausar,
religa ao retomar e remove ao terminar. A chave do modelo fica nas configurações do plugin.
Campos: model (opcional; padrão do plugin), sessionKeyStrategy, timeoutSec, instructions.`;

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
  const wanted = str(config.model);
  if (wanted && wanted !== (await currentModel(name))) {
    await log(`[hermes-kubernetes] trocando modelo para ${wanted}\n`);
    await setModel(name, wanted);
    await kubectl(["rollout", "status", `statefulset/${name}`, "--timeout=240s"]);
  }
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

function podExec(name, script, input) {
  return kubectl(["exec", "-i", `${name}-0`, "-c", "hermes", "--", "/bin/sh", "-c", script], input);
}

export async function execute(ctx) {
  const log = async (msg) => { try { await ctx.onLog?.("stdout", msg); } catch { /* ignore */ } };
  const config = ctx.config ?? {};
  const target = await resolveTarget(ctx, log);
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
    if (ctx.authToken) {
      try { await podExec(target.name, `rm -f ${tokenFile}`); } catch { /* best effort */ }
    }
  }
}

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
    { key: "instructions", label: "Instructions", type: "textarea" },
  ] };
}

export function createServerAdapter() {
  return {
    ...gateway,
    type,
    execute,
    testEnvironment,
    getConfigSchema,
    models,
    agentConfigurationDoc,
    runtimeToolDelivery: "invocation_context",
    supportsLocalAgentJwt: true,
  };
}
