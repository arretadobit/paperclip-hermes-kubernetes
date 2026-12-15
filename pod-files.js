// Arquivos nativos do Hermes dentro do pod: leitura (aba "Hermes" e tela de Skills),
// histórico versionado em git (um commit por execução) e lista de skills.
// Usado pelo adapter (index.js) e pelo plugin (dist/worker.js).
import { kubectl, str, HERMES_HOME, WORKSPACE } from "./k8s.js";

export const FILES = {
  soul: `${HERMES_HOME}/SOUL.md`,              // identidade: 1º bloco do prompt de sistema, sempre
  project: `${WORKSPACE}/HERMES.md`,           // regras do espaço de trabalho (TERMINAL_CWD)
  memory: `${HERMES_HOME}/memories/MEMORY.md`, // anotações do Hermes (ele escreve)
  user: `${HERMES_HOME}/memories/USER.md`,     // perfil de quem ele atende (ele escreve)
};
export const SKILLS_DIR = `${HERMES_HOME}/skills`;
export const ENTRY_DELIMITER = "\n§\n"; // separador de entradas do MemoryStore do Hermes
export const LIMITS = { memory: 2200, user: 1375 }; // limites padrão do MemoryStore do Hermes (caracteres)

// Histórico: repositório git separado (não é ".git", para o Hermes não tratar HERMES_HOME como projeto).
export const HISTORY_DIR = `${HERMES_HOME}/.paperclip-history`;
const TRACKED = ["SOUL.md", "workspace/HERMES.md", "memories", "skills"];
// Metadados internos do Hermes em skills/ (.usage.json, .bundled_manifest, .hub/, .archive/...) só fazem ruído.
const EXCLUDE = [
  "/skills/.*", "node_modules/", ".venv/", "venv/", "__pycache__/", "*.paperclip-tmp", "*.lock",
];

export function podExec(name, script, input) {
  return kubectl(["exec", "-i", `${name}-0`, "-c", "hermes", "--", "/bin/sh", "-c", script], input);
}

const GIT_ENV = `export GIT_DIR='${HISTORY_DIR}' GIT_WORK_TREE='${HERMES_HOME}'; cd '${HERMES_HOME}'`;

// Grava no histórico o estado atual (só se algo mudou). A mensagem vai pelo stdin.
export async function historyCommit(name, author, message) {
  const safeAuthor = author.replace(/[^\p{L}\p{N} ._()-]/gu, "").slice(0, 60) || "Hermes";
  const script = `set -e; ${GIT_ENV}
[ -d "$GIT_DIR" ] || git init -q
printf '%s\\n' ${EXCLUDE.map((e) => `'${e}'`).join(" ")} > "$GIT_DIR/info/exclude"
set --; for p in ${TRACKED.map((p) => `'${p}'`).join(" ")}; do [ -e "$p" ] && set -- "$@" "$p"; done
[ "$#" -gt 0 ] || { cat > /dev/null; exit 0; }
git add -A -- "$@"
git ls-files -ci --exclude-standard -z | xargs -0 -r git rm -q --cached --
gc() { git -c user.name='${safeAuthor}' -c user.email=hermes@paperclip.local -c commit.gpgsign=false commit -q --no-verify -F -; }
if git rev-parse -q --verify HEAD > /dev/null; then
  if git diff --cached --quiet; then cat > /dev/null; exit 0; fi
  gc
else
  cat > /dev/null; printf 'Estado inicial (primeira versão do histórico)' | gc
fi
git rev-parse --short HEAD`;
  return (await podExec(name, script, message)).trim();
}

function parseFrontmatter(text) {
  const m = text.match(/^---\s*\n([\s\S]*?)\n---/);
  const out = {};
  if (!m) return out;
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i <= 0 || /^\s/.test(line)) continue;
    let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[line.slice(0, i).trim()] = v;
  }
  return out;
}

// Skills do pod: caminho, nome, descrição (frontmatter) e se veio de fábrica (.bundled_manifest).
export async function listPodSkills(name) {
  const script = `cd '${SKILLS_DIR}' 2>/dev/null || exit 0
[ -f .bundled_manifest ] && sed 's/^/B /' .bundled_manifest
find . -path ./.hub -prune -o -path ./.archive -prune -o -name SKILL.md -type f -print 2>/dev/null | while read -r f; do
  printf 'S %s %s ' "$f" "$(stat -c %Y "$f")"; head -c 1500 "$f" | base64 -w0; echo; done`;
  const out = await podExec(name, script);
  const bundled = new Set();
  const skills = [];
  for (const line of out.split("\n")) {
    if (line.startsWith("B ")) { bundled.add(line.slice(2).split(":")[0].trim()); continue; }
    const m = line.match(/^S \.\/(.+)\/SKILL\.md (\d+) (\S*)$/);
    if (!m) continue;
    const fm = parseFrontmatter(Buffer.from(m[3], "base64").toString("utf8"));
    const key = m[1].split("/").pop();
    skills.push({
      path: m[1], key, name: fm.name || key, description: fm.description || "",
      bundled: bundled.has(fm.name || key) || bundled.has(key), modifiedAt: Number(m[2]) * 1000,
    });
  }
  return skills.sort((a, b) => Number(a.bundled) - Number(b.bundled) || a.path.localeCompare(b.path));
}

// Estado completo para a aba "Hermes": 4 arquivos, skills e últimos commits do histórico.
export async function readPodState(name, limit = 60) {
  const files = Object.values(FILES);
  const script = `for f in ${files.map((f) => `'${f}'`).join(" ")}; do if [ -f "$f" ]; then printf 'F %s %s ' "$f" "$(stat -c %Y "$f")"; base64 -w0 < "$f"; echo; fi; done
${GIT_ENV}; [ -d "$GIT_DIR" ] && git log -n ${Number(limit) | 0} --date=iso-strict --pretty=format:'C %h%x09%ad%x09%an%x09%s' --shortstat 2>/dev/null; echo`;
  const [out, skills] = await Promise.all([podExec(name, script), listPodSkills(name)]);
  const state = { files: {}, skills, history: [] };
  let last = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("F ")) {
      const [, path, mtime, b64 = ""] = line.split(" ");
      const key = Object.keys(FILES).find((k) => FILES[k] === path);
      if (key) state.files[key] = { path, content: Buffer.from(b64, "base64").toString("utf8"), modifiedAt: Number(mtime) * 1000 };
    } else if (line.startsWith("C ")) {
      const [hash, date, author, ...subject] = line.slice(2).split("\t");
      last = { hash, date, author, subject: subject.join("\t"), stat: "" };
      state.history.push(last);
    } else if (last && line.trim()) {
      last.stat = line.trim();
    }
  }
  for (const k of Object.keys(FILES)) if (!state.files[k]) state.files[k] = { path: FILES[k], content: null, modifiedAt: null };
  return state;
}

const SAFE_SKILL = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+){0,4}$/;
export async function readPodSkill(name, path) {
  if (!SAFE_SKILL.test(path) || path.split("/").includes("..")) throw new Error("caminho de skill inválido");
  return podExec(name, `head -c 200000 '${SKILLS_DIR}/${path}/SKILL.md'`);
}

const SAFE_HASH = /^[0-9a-f]{7,40}$/;
export async function readHistoryCommit(name, hash) {
  if (!SAFE_HASH.test(hash)) throw new Error("commit inválido");
  return podExec(name, `${GIT_ENV}; git show --no-color --format='%h %ad %an%n%s%n' --date=iso-strict --stat --patch '${hash}' | head -c 300000`);
}

// ---- Campos do dashboard -> arquivos nativos (adapter antes da execução e plugin ao salvar) ----
// Grava um arquivo no pod só se o conteúdo mudou (troca atômica). Caminho é constante, conteúdo vai pelo stdin.
const WRITE_IF_CHANGED = (f) => `set -e; F='${f}'; T="$F.paperclip-tmp"; mkdir -p "$(dirname "$F")"; cat > "$T";
if [ -f "$F" ] && [ "$(sha256sum < "$T")" = "$(sha256sum < "$F")" ]; then rm -f "$T"; else mv -f "$T" "$F"; echo changed; fi`;
// Grava só se o arquivo não existe ou está vazio (ponto de partida; depois o Hermes mantém).
const WRITE_IF_EMPTY = (f) => `set -e; F='${f}'; if [ -s "$F" ]; then cat > /dev/null; exit 0; fi;
mkdir -p "$(dirname "$F")"; cat > "$F.paperclip-tmp"; mv -f "$F.paperclip-tmp" "$F"; echo seeded`;

function withNewline(text) { return text.endsWith("\n") ? text : `${text}\n`; }

// Campos do dashboard -> arquivos nativos. Campo vazio = não mexe no arquivo do pod.
export async function syncFiles(name, config, log = async () => {}) {
  const changed = [];
  await podExec(name, `mkdir -p '${WORKSPACE}'`);
  const soul = str(config.soul);
  if (soul && (await podExec(name, WRITE_IF_CHANGED(FILES.soul), withNewline(soul))).includes("changed")) {
    changed.push("SOUL.md");
    await log("[hermes-kubernetes] SOUL.md atualizado a partir do dashboard\n");
  }
  const rules = str(config.workspaceRules);
  if (rules && (await podExec(name, WRITE_IF_CHANGED(FILES.project), withNewline(rules))).includes("changed")) {
    changed.push("HERMES.md");
    await log(`[hermes-kubernetes] ${FILES.project} atualizado a partir do dashboard\n`);
  }
  const seed = str(config.userSeed);
  if (seed) {
    // Uma linha só com "§" separa entradas, como no MemoryStore do Hermes.
    const body = seed.split(/\n\s*§\s*\n/).map((e) => e.trim()).filter(Boolean).join(ENTRY_DELIMITER);
    if ((await podExec(name, WRITE_IF_EMPTY(FILES.user), body)).includes("seeded")) {
      changed.push("USER.md inicial");
      await log("[hermes-kubernetes] USER.md inicial gravado (a partir de agora o Hermes mantém)\n");
    }
  }
  return changed;
}
