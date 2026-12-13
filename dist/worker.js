// Plugin "Hermes Kubernetes": ciclo de vida do pod Hermes de cada agente Hermes Kubernetes.
import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";
import {
  str, resourceName, applyHermes, isReady, exists, scale, podCount, deleteAll, remaining, kubectl, agentSelector, DEFAULT_MODEL,
} from "../k8s.js";
import { readPodState, readPodSkill, readHistoryCommit, LIMITS } from "../pod-files.js";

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
      await applyHermes({ agentId: req.agentId, companyId: req.companyId, anthropicKey: key, model });
      return done(req, (await isReady(name)) ? "complete" : "pending");
    }
    case "pausing": {
      if (!(await exists(name))) return done(req, "complete");
      await scale(name, 0);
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

function registerData(ctx) {
  ctx.data.register("hermes-state", async (params) => {
    const { name, agent } = await hermesTarget(params);
    if (!name) return { supported: false, adapterType: agent.adapterType };
    if (!(await isReady(name))) return { supported: true, running: false };
    const state = await readPodState(name);
    return { supported: true, running: true, limits: LIMITS, ...state };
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
