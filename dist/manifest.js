const manifest = {
  id: "arretadobit.hermes-kubernetes",
  apiVersion: 1,
  version: "0.11.1",
  displayName: "Hermes Kubernetes",
  description: "Cria, pausa, retoma e remove o pod Hermes persistente de cada agente Hermes Kubernetes · arretadobit.com",
  author: "arretadobit",
  categories: ["automation"],
  capabilities: ["agents.read", "agents.lifecycle.manage", "secrets.read-ref", "ui.detailTab.register", "events.subscribe"],
  agentLifecycle: true,
  entrypoints: { worker: "./dist/worker.js", ui: "./dist/ui" },
  ui: {
    slots: [
      { type: "detailTab", id: "hermes-files", displayName: "Hermes", exportName: "HermesAgentTab", entityTypes: ["agent"] },
    ],
  },
  instanceConfigSchema: {
    type: "object",
    properties: {
      anthropicApiKey: {
        type: "string",
        format: "secret-ref",
        title: "Anthropic API key",
        description: "Opcional. Se vazio, usa o Secret hermes-kubernetes-anthropic do namespace.",
      },
      defaultModel: {
        type: "string",
        title: "Modelo padrão",
        default: "claude-sonnet-5-5",
        enum: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2"],
        description: "Usado quando o agente não escolhe um modelo.",
      },
      keepDataOnTerminate: {
        type: "boolean",
        title: "Manter o disco ao terminar o agente",
        default: false,
        description: "Se ligado, o PVC (memória do Hermes) não é apagado ao terminar o agente.",
      },
    },
  },
};
export default manifest;
