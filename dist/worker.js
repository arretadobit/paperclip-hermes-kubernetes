// Plugin "Hermes Kubernetes": ciclo de vida do pod Hermes de cada agente Hermes Kubernetes.
import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";
import {
  str, resourceName, applyHermes, isReady, exists, scale, podCount, deleteAll, remaining, kubectl, agentSelector, DEFAULT_MODEL,
  labelsFor, selectorFor, envValue, applyTimezone } from "../k8s.js";
import { readPodState, readPodSkill, readHistoryCommit, LIMITS, syncFiles, historyCommit, podExec } from "../pod-files.js";
import { applySlack, slackStatus } from "../slack.js";
import { applyMcp } from "../mcp.js";
import { applyPodEnv } from "../podenv.js";
import { applyEgress, effectiveRules, readEgressEvents, proxyReady, scaleProxy, ALWAYS } from "../egress.js";
import { createHash } from "node:crypto";

const ADAPTER_TYPES = new Set(["hermes_kubernetes"]);
const versions = new Map(); // agentId -> maior versão vista (cerca de revisão)
let host = null;            // PluginContext recebido no setup

function done(req, status) { return { operationId: req.operationId, version: req.version, status }; }

// Chave: segredo escolhido no plugin (dashboard) OU, se vazio, o Secret compartilhado do cluster
// (hermes-kubernetes-anthropic, chave ANTHROPIC_API_KEY). Nunca é logada.
const SHARED_SECRET = "hermes-kubernetes-anthropic";
async function anthropicKey(companyId) {
  const cfg = (await host.config.get(companyId)) || {};
  if (cfg.anthropicApiKey) {
    const key = str(await host.secrets.resolve(cfg.anthropicApiKey, { companyId, configPath: "anthropicApiKey" }));
    if (key) return { key, cfg };
  }
  let b64 = "";
  try { b64 = str(await kubectl(["get", "secret", SHARED_SECRET, "-o", "jsonpath={.data.ANTHROPIC_API_KEY}"])); } catch {}
  const key = b64 ? Buffer.from(b64, "base64").toString("utf8").trim() : "";
  if (!key) throw new Error("Hermes Kubernetes: configure a Anthropic API key no plugin (ou o Secret hermes-kubernetes-anthropic no k3s).");
  return { key, cfg };
}

async function handle(req) {
  const agent = await host.agents.get(req.agentId, req.companyId);
  const name = resourceName(req.agentId);
  const isHermes = ADAPTER_TYPES.has(agent?.adapterType);
  switch (req.phase) {
    case "preparing":
    case "resuming": {
      if (!isHermes) return done(req, "complete");
      // Sempre reaplica: leva chave/modelo atuais ao pod (o checksum no StatefulSet faz o rollout só se mudou).
      const { key, cfg } = await anthropicKey(req.companyId);
      const model = str(agent.adapterConfig?.model) || str(cfg.defaultModel) || DEFAULT_MODEL;
      await applyHermes({ agentId: req.agentId, companyId: req.companyId, anthropicKey: key, model, egress: agent.adapterConfig });
      return done(req, (await isReady(name)) ? "complete" : "pending");
    }
    case "pausing": {
      if (!(await exists(name))) return done(req, "complete");
      await scale(name, 0);
      await scaleProxy(name, 0);
      return done(req, (await podCount(req.agentId)) === 0 ? "complete" : "pending");
    }
    case "cleaning_up": {
      const cfg = await host.config.get(req.companyId).catch(() => ({}));
      if (cfg.keepDataOnTerminate === true) {
        await kubectl(["delete", "statefulset,service,secret,networkpolicy", "-l", agentSelector(req.agentId), "--wait=false", "--ignore-not-found"]);
        const left = (await kubectl(["get", "statefulset,service,secret,networkpolicy,pods", "-l", agentSelector(req.agentId), "-o", "name"])).trim();
        return done(req, left ? "pending" : "complete");
      }
      if ((await remaining(req.agentId)) === 0) return done(req, "complete");
      await deleteAll(req.agentId);
      return done(req, (await remaining(req.agentId)) === 0 ? "complete" : "pending");
    }
    default:
      return done(req, "complete");
  }
}

// Aba "Hermes" do agente: só lê o pod de agentes Hermes Kubernetes da própria empresa.
async function hermesTarget(params) {
  const companyId = str(params?.companyId), agentId = str(params?.agentId);
  if (!companyId || !agentId) throw new Error("companyId e agentId são obrigatórios");
  const agent = await host.agents.get(agentId, companyId);
  if (!agent) throw new Error("agente não encontrado");
  if (!ADAPTER_TYPES.has(agent.adapterType)) return { name: null, agent };
  return { name: resourceName(agentId), agent };
}

// Salvou o agente no dashboard: leva SOUL.md/HERMES.md/USER.md inicial e a rede ao pod na hora,
// sem esperar a próxima execução. Pod parado: o adapter/plugin aplicam ao retomar ou executar.
const applied = new Map(); // agentId -> hash dos campos já aplicados
const APPLY_KEYS = ["soul", "workspaceRules", "userSeed", "egressMode", "egressAllow", "slackEnabled", "slackAllowedUsers", "slackHomeChannel", "slackFreeChannels", "timezone", "mcpServers", "sttServer", "disabledToolsets", "podEnv"];
async function onAgentUpdated(event) {
  const agentId = str(event.entityId), companyId = str(event.companyId);
  if (!agentId || !companyId) return;
  const agent = await host.agents.get(agentId, companyId);
  if (!agent || !ADAPTER_TYPES.has(agent.adapterType)) return;
  const cfg = agent.adapterConfig ?? {};
  const sum = createHash("sha256").update(JSON.stringify(APPLY_KEYS.map((k) => cfg[k] ?? null))).digest("hex");
  if (applied.get(agentId) === sum) return;
  const name = resourceName(agentId);
  if (!(await isReady(name))) return;
  const busy = agent.status === "running";
  await historyCommit(name, "Hermes", "Mudanças fora das execuções do Paperclip (antes de salvar no dashboard)").catch(() => {});
  const changed = await syncFiles(name, cfg);
  if (changed.length) await historyCommit(name, "Paperclip", `Dashboard: ${changed.join(", ")} (salvo no Harness/Runtime)`).catch(() => {});
  const net = await applyEgress({ name, labels: labelsFor(agentId, companyId), selector: selectorFor(agentId), config: cfg, allowRollout: !busy });
  const chat = await applySlack({ name, labels: labelsFor(agentId, companyId), config: cfg, allowRollout: !busy });
  const tz = await applyTimezone({ name, config: cfg, allowRollout: !busy });
  const mcp = await applyMcp({ name, labels: labelsFor(agentId, companyId), config: cfg, allowRollout: !busy });
  const penv = await applyPodEnv({ name, labels: labelsFor(agentId, companyId), config: cfg, allowRollout: !busy });
  if (net.applied && !chat.pending && !tz.pending && !mcp.pending && !penv.pending) applied.set(agentId, sum);
  host.logger.info(`hermes-kubernetes: salvo no dashboard aplicado em ${name}: ${changed.join(", ") || "arquivos sem mudança"}; rede ${net.mode}${net.pendingMode ? " (modo fica para a próxima execução)" : ""}; slack ${chat.state}${chat.pending ? " (fica para a próxima execução)" : ""}; fuso ${tz.timezone || "servidor"}${tz.pending ? " (fica para a próxima execução)" : ""}; mcp ${mcp.servers.join(",") || "nenhum"}${mcp.pending ? " (fica para a próxima execução)" : ""}; env ${penv.names.join(",") || "nenhuma"}${penv.pending ? " (fica para a próxima execução)" : ""}`);
}

function registerData(ctx) {
  ctx.data.register("hermes-state", async (params) => {
    const { name, agent } = await hermesTarget(params);
    if (!name) return { supported: false, adapterType: agent.adapterType };
    if (!(await isReady(name))) return { supported: true, running: false };
    const state = await readPodState(name);
    const cfg = agent.adapterConfig ?? {};
    return { supported: true, running: true, limits: LIMITS, ...state,
      configured: { soul: str(cfg.soul), project: str(cfg.workspaceRules), userSeed: str(cfg.userSeed) } };
  });
  ctx.data.register("hermes-egress", async (params) => {
    const { name, agent } = await hermesTarget(params);
    if (!name) throw new Error("agente não é Hermes Kubernetes");
    const { mode, rules, invalid, fixed } = effectiveRules(agent.adapterConfig ?? {});
    const restricted = Boolean(await envValue(name, "HTTPS_PROXY"));
    const ready = restricted && (await proxyReady(name));
    let events = [];
    if (ready) { try { events = await readEgressEvents(name, 400); } catch { /* proxy reiniciando */ } }
    return { mode, effective: restricted ? "restricted" : "open", proxyReady: ready, always: ALWAYS.length,
      rules: rules.map((r, i) => ({ kind: r.kind, value: r.value, port: r.port, fixed: i < fixed, note: r.note ?? "" })),
      invalid, events };
  });
  ctx.data.register("hermes-slack", async (params) => {
    const { name, agent } = await hermesTarget(params);
    if (!name) throw new Error("agente não é Hermes Kubernetes");
    return slackStatus(name, agent.adapterConfig ?? {}, podExec);
  });
  ctx.data.register("hermes-skill", async (params) => {
    const { name } = await hermesTarget(params);
    if (!name) throw new Error("agente não é Hermes Kubernetes");
    return { path: str(params.path), content: await readPodSkill(name, str(params.path)) };
  });
  ctx.data.register("hermes-commit", async (params) => {
    const { name } = await hermesTarget(params);
    if (!name) throw new Error("agente não é Hermes Kubernetes");
    return { hash: str(params.hash), patch: await readHistoryCommit(name, str(params.hash)) };
  });
}

const plugin = definePlugin({
  async setup(ctx) {
    host = ctx;
    registerData(ctx);
    ctx.events.on("agent.updated", async (event) => {
      try { await onAgentUpdated(event); } catch (e) { ctx.logger.error(`hermes-kubernetes: aplicar ao salvar falhou: ${e.message}`); }
    });
    ctx.logger.info("hermes-kubernetes: plugin pronto");
  },
  async onHealth() {
    try {
      const can = (await kubectl(["auth", "can-i", "create", "statefulsets.apps"])).trim();
      return can === "yes" ? { status: "ok", message: "k3s acessível" } : { status: "degraded", message: "sem permissão no namespace" };
    } catch (e) {
      return { status: "degraded", message: `k3s inacessível: ${e.message}` };
    }
  },
  async onAgentLifecycle(req) {
    const seen = versions.get(req.agentId) ?? -1;
    if (req.version < seen) throw new Error("pedido de ciclo de vida desatualizado");
    versions.set(req.agentId, req.version);
    try {
      return await handle(req);
    } catch (e) {
      host?.logger.error(`ciclo de vida ${req.phase} falhou para ${req.agentId}: ${e.message}`);
      throw e;
    }
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
