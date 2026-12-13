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
    background: tone === "hermes" ? "rgba(34,197,94,.15)" : tone === "paperclip" ? "rgba(59,130,246,.15)" : "rgba(127,127,127,.15)",
  }),
  bar: (pct) => ({ height: 6, borderRadius: 3, background: `linear-gradient(90deg, ${pct > 90 ? "#ef4444" : pct > 70 ? "#f59e0b" : "#22c55e"} ${pct}%, rgba(127,127,127,.2) ${pct}%)` }),
};

function when(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  return d.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}

function FileView({ file, hint, empty }) {
  if (!file?.content) return h("div", { style: css.card }, h("div", { style: css.muted }, empty));
  return h("div", { style: { display: "grid", gap: 8 } },
    h("div", { style: css.row },
      h("code", { style: css.muted }, file.path),
      h("span", { style: css.muted }, `alterado em ${when(file.modifiedAt)}`)),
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
    ["soul", "Identidade"], ["project", "Regras"], ["memory", "Memória"], ["user", "Perfil"],
    ["skills", `Skills (${data.skills.length})`], ["history", `Histórico (${data.history.length})`],
  ];
  let body;
  if (tab === "soul") body = h(FileView, { file: f.soul, empty: "Sem SOUL.md: o Hermes usa a identidade padrão.", hint: "SOUL.md: quem o agente é. Primeiro bloco do prompt, sempre carregado. Se o campo SOUL.md do Harness/Runtime estiver preenchido, ele substitui este arquivo antes de cada execução." });
  else if (tab === "project") body = h(FileView, { file: f.project, empty: "Sem HERMES.md na pasta de trabalho.", hint: "HERMES.md: regras da pasta de trabalho (/opt/data/workspace), carregadas em toda sessão. Editável no Harness/Runtime." });
  else if (tab === "memory") body = h(EntriesView, { file: f.memory, limit: data.limits.memory, empty: "O Hermes ainda não anotou nada.", hint: "MEMORY.md: anotações que o próprio Hermes faz (fatos do ambiente, lições, convenções). Só ele escreve." });
  else if (tab === "user") body = h(EntriesView, { file: f.user, limit: data.limits.user, empty: "Perfil vazio.", hint: "USER.md: o que o Hermes sabe de quem ele atende. Começa com o USER.md inicial do Harness/Runtime; depois o Hermes mantém." });
  else if (tab === "skills") body = h(SkillsView, { skills: data.skills, companyId, agentId });
  else body = h(HistoryView, { history: data.history, companyId, agentId });

  return h("div", { style: css.wrap },
    h("div", { style: css.row },
      h("div", { style: css.muted }, "Arquivos vivos do pod do Hermes: o que ele sabe agora, não só o que foi configurado."),
      h("button", { style: css.btn, onClick: () => refresh() }, loading ? "Atualizando…" : "Atualizar")),
    h("div", { style: css.tabs }, tabs.map(([k, label]) => h("button", { key: k, style: css.tab(tab === k), onClick: () => setTab(k) }, label))),
    body);
}
