// Aba "Hermes" na página do agente: o que o Hermes sabe AGORA (lido do pod), skills e histórico.
// ESM sem build: "react" e "@paperclipai/plugin-sdk/ui" são fornecidos pelo host.
import * as React from "react";
import { usePluginData, MarkdownBlock, Spinner } from "@paperclipai/plugin-sdk/ui";

const h = React.createElement;
const { useState } = React;
const ENTRY_DELIMITER = "\n§\n";

const css = {
  wrap: { display: "grid", gap: 16, padding: "8px 0", fontSize: 14 },
  muted: { opacity: 0.65, fontSize: 12 },
  tabs: { display: "flex", gap: 4, flexWrap: "wrap", borderBottom: "1px solid rgba(127,127,127,.25)" },
  tab: (on) => ({
    padding: "8px 12px", border: "none", background: "none", cursor: "pointer", color: "inherit", font: "inherit",
    borderBottom: on ? "2px solid currentColor" : "2px solid transparent", opacity: on ? 1 : 0.6, fontWeight: on ? 600 : 400,
  }),
  card: { border: "1px solid rgba(127,127,127,.25)", borderRadius: 8, padding: 12 },
  row: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 },
  btn: { border: "1px solid rgba(127,127,127,.35)", borderRadius: 6, background: "none", color: "inherit", padding: "4px 10px", cursor: "pointer", font: "inherit", fontSize: 12 },
  pre: { whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "ui-monospace, monospace", fontSize: 12, margin: 0, maxHeight: 520, overflow: "auto" },
  badge: (tone) => ({
    fontSize: 11, padding: "1px 8px", borderRadius: 999, whiteSpace: "nowrap",
    background: tone === "hermes" ? "rgba(34,197,94,.15)" : tone === "paperclip" ? "rgba(59,130,246,.15)"
      : tone === "warn" ? "rgba(245,158,11,.18)" : tone === "bad" ? "rgba(239,68,68,.18)" : "rgba(127,127,127,.15)",
  }),
  bar: (pct) => ({ height: 6, borderRadius: 3, background: `linear-gradient(90deg, ${pct > 90 ? "#ef4444" : pct > 70 ? "#f59e0b" : "#22c55e"} ${pct}%, rgba(127,127,127,.2) ${pct}%)` }),
};

function when(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  return d.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}

const norm = (t) => (t ?? "").replace(/\r\n/g, "\n").trim();

// Compara o arquivo do pod com o campo do Harness/Runtime.
function SyncBadge({ file, configured, field }) {
  if (!configured) return h("span", { style: css.badge("") }, `Campo ${field} vazio no Harness/Runtime: o pod é a fonte`);
  if (norm(file?.content) === norm(configured)) return h("span", { style: css.badge("hermes") }, "Igual ao Harness/Runtime ✓");
  return h("span", { style: css.badge("warn") }, "Diferente do Harness/Runtime: o pod recebe a versão do dashboard ao salvar o agente ou na próxima execução");
}

function FileView({ file, hint, empty, configured, field }) {
  const badge = field ? h("div", null, h(SyncBadge, { file, configured, field })) : null;
  if (!file?.content) return h("div", { style: { display: "grid", gap: 8 } }, badge, h("div", { style: css.card }, h("div", { style: css.muted }, empty)));
  return h("div", { style: { display: "grid", gap: 8 } },
    h("div", { style: css.row },
      h("code", { style: css.muted }, file.path),
      h("span", { style: css.muted }, `alterado em ${when(file.modifiedAt)}`)),
    badge,
    hint ? h("div", { style: css.muted }, hint) : null,
    h("div", { style: css.card }, h(MarkdownBlock, { content: file.content })));
}

function EntriesView({ file, limit, empty, hint }) {
  const text = file?.content ?? "";
  const items = text.split(ENTRY_DELIMITER).map((e) => e.trim()).filter(Boolean);
  const used = items.join(ENTRY_DELIMITER).length;
  const pct = Math.min(100, Math.round((used / limit) * 100));
  return h("div", { style: { display: "grid", gap: 8 } },
    h("div", { style: css.row },
      h("code", { style: css.muted }, file?.path ?? ""),
      h("span", { style: css.muted }, file?.modifiedAt ? `alterado em ${when(file.modifiedAt)}` : "")),
    h("div", { style: css.muted }, hint),
    h("div", { style: { display: "grid", gap: 4 } },
      h("div", { style: css.bar(pct) }),
      h("div", { style: css.muted }, `${used} de ${limit} caracteres (${pct}%) · ${items.length} entrada(s)`)),
    items.length
      ? items.map((e, i) => h("div", { key: i, style: css.card }, h("div", { style: css.pre }, e)))
      : h("div", { style: css.card }, h("div", { style: css.muted }, empty)));
}

function SkillBody({ companyId, agentId, path }) {
  const { data, loading, error } = usePluginData("hermes-skill", { companyId, agentId, path });
  if (loading) return h(Spinner, { size: "sm" });
  if (error) return h("div", { style: css.muted }, `Erro: ${error.message}`);
  const text = data?.content ?? "";
  const m = text.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/);
  return h("div", { style: { display: "grid", gap: 8 } },
    m ? h("div", { style: { ...css.pre, ...css.muted } }, m[1]) : null,
    h(MarkdownBlock, { content: m ? text.slice(m[0].length) : text }));
}

function SkillsView({ skills, companyId, agentId }) {
  const [open, setOpen] = useState(null);
  const [showBundled, setShowBundled] = useState(false);
  const own = skills.filter((s) => !s.bundled), bundled = skills.filter((s) => s.bundled);
  const item = (s) => h("div", { key: s.path, style: css.card },
    h("div", { style: { ...css.row, cursor: "pointer" }, onClick: () => setOpen(open === s.path ? null : s.path) },
      h("div", null,
        h("div", { style: { fontWeight: 600 } }, s.name),
        h("div", { style: css.muted }, s.description || s.path)),
      h("div", { style: { display: "flex", gap: 8, alignItems: "center" } },
        h("span", { style: css.badge(s.bundled ? "" : "hermes") }, s.bundled ? "de fábrica" : "criada pelo Hermes"),
        h("span", { style: css.muted }, when(s.modifiedAt)))),
    open === s.path ? h("div", { style: { marginTop: 12 } }, h(SkillBody, { companyId, agentId, path: s.path })) : null);
  return h("div", { style: { display: "grid", gap: 8 } },
    h("div", { style: css.muted }, "Skills ficam em /opt/data/skills/<categoria>/<nome>/SKILL.md no disco do pod. O Hermes cria e melhora as próprias skills; cada mudança aparece no Histórico."),
    h("div", { style: { fontWeight: 600, marginTop: 4 } }, `Criadas ou alteradas pelo Hermes (${own.length})`),
    own.length ? own.map(item) : h("div", { style: css.muted }, "Nenhuma ainda."),
    h("div", { style: css.row },
      h("div", { style: { fontWeight: 600, marginTop: 8 } }, `De fábrica (${bundled.length})`),
      h("button", { style: css.btn, onClick: () => setShowBundled(!showBundled) }, showBundled ? "Esconder" : "Mostrar")),
    showBundled ? bundled.map(item) : null);
}

function Patch({ text }) {
  const lines = (text ?? "").split("\n");
  return h("div", { style: css.pre }, lines.map((l, i) => {
    let color;
    if (l.startsWith("+") && !l.startsWith("+++")) color = "#22c55e";
    else if (l.startsWith("-") && !l.startsWith("---")) color = "#ef4444";
    else if (l.startsWith("@@") || l.startsWith("diff --git")) color = "#60a5fa";
    return h("div", { key: i, style: color ? { color } : undefined }, l || " ");
  }));
}

function CommitBody({ companyId, agentId, hash }) {
  const { data, loading, error } = usePluginData("hermes-commit", { companyId, agentId, hash });
  if (loading) return h(Spinner, { size: "sm" });
  if (error) return h("div", { style: css.muted }, `Erro: ${error.message}`);
  return h(Patch, { text: data?.patch });
}

function HistoryView({ history, companyId, agentId }) {
  const [open, setOpen] = useState(null);
  if (!history.length) return h("div", { style: css.card }, h("div", { style: css.muted }, "Sem histórico ainda: ele começa na próxima execução do agente."));
  return h("div", { style: { display: "grid", gap: 8 } },
    h("div", { style: css.muted }, "Uma versão por execução: quem mudou (Hermes ou o dashboard do Paperclip) e o que mudou em SOUL.md, HERMES.md, memória, perfil e skills. Clique para ver a diferença."),
    history.map((c) => h("div", { key: c.hash, style: css.card },
      h("div", { style: { ...css.row, cursor: "pointer" }, onClick: () => setOpen(open === c.hash ? null : c.hash) },
        h("div", null,
          h("div", null, c.subject),
          h("div", { style: css.muted }, `${when(Date.parse(c.date))} · ${c.hash}${c.stat ? ` · ${c.stat}` : ""}`)),
        h("span", { style: css.badge(c.author === "Hermes" ? "hermes" : c.author === "Paperclip" ? "paperclip" : "") }, c.author)),
      open === c.hash ? h("div", { style: { marginTop: 12 } }, h(CommitBody, { companyId, agentId, hash: c.hash })) : null)));
}

const MODE_LABEL = {
  open: "Liberado: qualquer site HTTPS",
  allowlist: "Só a lista (+ Anthropic)",
  blocked: "Bloqueado (só Anthropic)",
};

function NetworkView({ companyId, agentId }) {
  const { data, loading, error, refresh } = usePluginData("hermes-egress", { companyId, agentId });
  const [showAllowed, setShowAllowed] = useState(false);
  if (loading && !data) return h(Spinner, { size: "sm" });
  if (error) return h("div", { style: css.card }, `Não consegui ler a rede: ${error.message}`);
  const restrictedWanted = data.mode !== "open";
  const inSync = (data.effective === "restricted") === restrictedWanted;
  const denied = data.events.filter((e) => !e.ok);
  const allowed = data.events.filter((e) => e.ok);
  const byHost = {};
  for (const e of allowed) { const k = `${e.host}:${e.port}`; byHost[k] = byHost[k] || { n: 0, last: e.t }; byHost[k].n += 1; }
  return h("div", { style: { display: "grid", gap: 12 } },
    h("div", { style: css.card },
      h("div", { style: css.row },
        h("div", null,
          h("div", { style: { fontWeight: 600 } }, `Acesso à internet: ${MODE_LABEL[data.mode]}`),
          h("div", { style: css.muted }, "Configure em Harness/Runtime → Acesso à internet e Hosts permitidos. A Anthropic e o Paperclip ficam sempre liberados.")),
        h("button", { style: css.btn, onClick: () => refresh() }, loading ? "Atualizando…" : "Atualizar")),
      h("div", { style: { marginTop: 8 } },
        inSync
          ? h("span", { style: css.badge("hermes") }, data.effective === "restricted" ? (data.proxyReady ? "Valendo no pod ✓ (proxy de saída ativo)" : "Proxy de saída subindo…") : "Valendo no pod ✓")
          : h("span", { style: css.badge("warn") }, "Pendente: o modo novo ainda não vale no pod. Ele é aplicado ao salvar (se o agente não estiver executando) ou no início da próxima execução; o pod reinicia."))),
    restrictedWanted ? h("div", { style: css.card },
      h("div", { style: { fontWeight: 600, marginBottom: 6 } }, `Permitidos (${data.rules.length})`),
      data.rules.map((r, i) => h("div", { key: i, style: { ...css.row, padding: "2px 0" } },
        h("code", null, `${r.kind === "suffix" ? "*." : ""}${r.value}${r.port !== 443 ? `:${r.port}` : ""}`),
        h("span", { style: css.muted }, r.fixed ? `sempre (${r.note})` : r.kind === "cidr" ? "IP/rede" : r.kind === "suffix" ? "domínio e subdomínios" : "domínio"))),
      data.invalid.length ? h("div", { style: { marginTop: 8 } }, h("span", { style: css.badge("bad") }, `Ignorados (formato inválido): ${data.invalid.join(", ")}`)) : null) : null,
    data.effective === "restricted" ? h("div", { style: css.card },
      h("div", { style: { fontWeight: 600, marginBottom: 6 } }, `Tentativas bloqueadas (${denied.length})`),
      h("div", { style: { ...css.muted, marginBottom: 6 } }, "Cada vez que o agente tenta sair para um host fora da lista. Hosts estranhos aqui podem indicar um documento ou site tentando enganar o agente."),
      denied.length
        ? denied.slice(0, 100).map((e, i) => h("div", { key: i, style: { ...css.row, padding: "2px 0" } },
            h("code", null, `${e.host}:${e.port}`),
            h("span", { style: css.muted }, `${when(Date.parse(e.t))}${e.reason ? ` · ${e.reason}` : ""}`)))
        : h("div", { style: css.muted }, "Nenhuma."),
      h("div", { style: { ...css.row, marginTop: 10 } },
        h("div", { style: { fontWeight: 600 } }, `Conexões permitidas (${allowed.length})`),
        h("button", { style: css.btn, onClick: () => setShowAllowed(!showAllowed) }, showAllowed ? "Esconder" : "Mostrar")),
      showAllowed ? Object.entries(byHost).map(([k, v]) => h("div", { key: k, style: { ...css.row, padding: "2px 0" } },
        h("code", null, k), h("span", { style: css.muted }, `${v.n}× · última ${when(Date.parse(v.last))}`))) : null,
      h("div", { style: { ...css.muted, marginTop: 8 } }, "O registro fica no proxy e recomeça quando o agente é pausado e retomado.")) : null);
}

function SlackView({ companyId, agentId }) {
  const { data, loading, error, refresh } = usePluginData("hermes-slack", { companyId, agentId });
  const [showLog, setShowLog] = useState(false);
  if (loading && !data) return h(Spinner, { size: "sm" });
  if (error) return h("div", { style: css.card }, `Não consegui ler o estado do Slack: ${error.message}`);
  let status;
  if (!data.enabled) status = data.wired ? h("span", { style: css.badge("warn") }, "Desligada no dashboard; a conexão sai do pod ao salvar (ou na próxima execução)")
    : h("span", { style: css.badge("") }, "Desligada");
  else if (!data.hasTokens) status = h("span", { style: css.badge("warn") }, "Faltam os tokens: cadastre SLACK_BOT_TOKEN e SLACK_APP_TOKEN em Secrets & variables do agente e rode uma tarefa");
  else if (!data.inSync) status = h("span", { style: css.badge("warn") }, "Pendente: aplica ao salvar (se o agente não estiver executando) ou no início da próxima execução; o pod reinicia");
  else if (data.connected) status = h("span", { style: css.badge("hermes") }, "Conectado ao Slack ✓");
  else if (/fail|error/i.test(data.lastStatus)) status = h("span", { style: css.badge("bad") }, "Falha ao conectar: veja o registro abaixo");
  else status = h("span", { style: css.badge("warn") }, "Conectando…");
  return h("div", { style: { display: "grid", gap: 12 } },
    h("div", { style: css.card },
      h("div", { style: css.row },
        h("div", null,
          h("div", { style: { fontWeight: 600 } }, `Conversa pelo Slack: ${data.enabled ? "ligada" : "desligada"}`),
          h("div", { style: css.muted }, "O pod abre a conexão com o Slack (Socket Mode): nada da sua rede fica exposto. Configure em Harness/Runtime → Conversa pelo Slack.")),
        h("button", { style: css.btn, onClick: () => refresh() }, loading ? "Atualizando…" : "Atualizar")),
      h("div", { style: { marginTop: 8 } }, status)),
    data.enabled ? h("div", { style: css.card },
      h("div", { style: { fontWeight: 600, marginBottom: 6 } }, `Quem pode falar com o agente (${data.users.length})`),
      data.users.length ? data.users.map((u) => h("div", { key: u }, h("code", null, u)))
        : h("span", { style: css.badge("bad") }, "Ninguém: o agente ignora todas as mensagens. Preencha \"Slack: quem pode falar com o agente\"."),
      data.invalidUsers.length ? h("div", { style: { marginTop: 6 } }, h("span", { style: css.badge("bad") }, `Ignorados (não parecem Member ID): ${data.invalidUsers.join(", ")}`)) : null,
      h("div", { style: { fontWeight: 600, margin: "10px 0 6px" } }, "Canal de avisos"),
      data.homeChannel ? h("code", null, data.homeChannel)
        : h("div", { style: css.muted }, data.homeChannelInvalid ? "ID inválido (deve começar com C)." : "Nenhum: o agente só responde quando alguém fala com ele."),
      h("div", { style: { fontWeight: 600, margin: "10px 0 6px" } }, "Canais sem precisar marcar"),
      data.freeChannels.length ? data.freeChannels.map((c) => h("div", { key: c }, h("code", null, c)))
        : h("div", { style: css.muted }, "Nenhum: nos canais o agente só responde quando é marcado (@). Em mensagem direta não precisa."),
      data.invalidFreeChannels.length ? h("div", { style: { marginTop: 6 } }, h("span", { style: css.badge("bad") }, `Ignorados (não parecem ID de canal): ${data.invalidFreeChannels.join(", ")}`)) : null) : null,
    data.wired ? h("div", { style: css.card },
      h("div", { style: css.row },
        h("div", { style: { fontWeight: 600 } }, `Registro do Slack no pod (${data.log.length})`),
        h("button", { style: css.btn, onClick: () => setShowLog(!showLog) }, showLog ? "Esconder" : "Mostrar")),
      showLog ? h("pre", { style: { ...css.pre, marginTop: 8 } }, data.log.join("\n") || "Vazio.") : null) : null);
}

export function HermesAgentTab({ context }) {
  const companyId = context.companyId, agentId = context.entityId;
  const [tab, setTab] = useState("soul");
  const { data, loading, error, refresh } = usePluginData("hermes-state", { companyId, agentId });

  if (loading && !data) return h("div", { style: css.wrap }, h(Spinner, { label: "Lendo o pod do Hermes" }));
  if (error) return h("div", { style: css.wrap }, h("div", { style: css.card }, `Não consegui ler o pod: ${error.message}`));
  if (!data?.supported) return h("div", { style: css.wrap }, h("div", { style: css.muted }, "Este agente não usa o Hermes Kubernetes."));
  if (!data.running) return h("div", { style: css.wrap }, h("div", { style: css.card }, "O pod do Hermes está parado (agente pausado). Retome o agente para ver os arquivos."));

  const f = data.files;
  const tabs = [
    ["soul", "Personalidade (SOUL.md)"], ["project", "Regras (HERMES.md)"], ["memory", "Memória"], ["user", "Perfil"],
    ["skills", `Skills (${data.skills.length})`], ["history", `Histórico (${data.history.length})`], ["network", "Rede"], ["slack", "Slack"],
  ];
  let body;
  const cfg = data.configured ?? {};
  if (tab === "soul") body = h(FileView, { file: f.soul, configured: cfg.soul, field: "SOUL.md", empty: "Sem SOUL.md: o Hermes usa a identidade padrão.", hint: "SOUL.md: quem o agente é (personalidade, tom, limites). Primeiro bloco do prompt, sempre carregado. Edite no Harness/Runtime." });
  else if (tab === "project") body = h(FileView, { file: f.project, configured: cfg.project, field: "HERMES.md", empty: "Sem HERMES.md na pasta de trabalho.", hint: "HERMES.md: regras de trabalho, na pasta /opt/data/workspace, carregadas em toda sessão. Edite no Harness/Runtime." });
  else if (tab === "memory") body = h(EntriesView, { file: f.memory, limit: data.limits.memory, empty: "O Hermes ainda não anotou nada.", hint: "MEMORY.md: anotações que o próprio Hermes faz (fatos do ambiente, lições, convenções). Só ele escreve." });
  else if (tab === "user") body = h(EntriesView, { file: f.user, limit: data.limits.user, empty: "Perfil vazio.", hint: "USER.md: o que o Hermes sabe de quem ele atende. Começa com o USER.md inicial do Harness/Runtime; depois o Hermes mantém." });
  else if (tab === "skills") body = h(SkillsView, { skills: data.skills, companyId, agentId });
  else if (tab === "network") body = h(NetworkView, { companyId, agentId });
  else if (tab === "slack") body = h(SlackView, { companyId, agentId });
  else body = h(HistoryView, { history: data.history, companyId, agentId });

  return h("div", { style: css.wrap },
    h("div", { style: css.row },
      h("div", { style: css.muted }, "Arquivos vivos do pod do Hermes: o que ele sabe agora, não só o que foi configurado."),
      h("button", { style: css.btn, onClick: () => refresh() }, loading ? "Atualizando…" : "Atualizar")),
    h("div", { style: css.tabs }, tabs.map(([k, label]) => h("button", { key: k, style: css.tab(tab === k), onClick: () => setTab(k) }, label))),
    body);
}
