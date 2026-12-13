// Código compartilhado (adapter + plugin): recursos do Hermes no k3s via kubectl.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export const NAMESPACE = process.env.PAPERCLIP_HERMES_K8S_NAMESPACE || "hermes-kubernetes";
export const KUBECONFIG = process.env.PAPERCLIP_HERMES_K8S_KUBECONFIG || join(homedir(), ".paperclip", "hermes-kubernetes", "kubeconfig");
export const KUBECTL = process.env.PAPERCLIP_HERMES_K8S_KUBECTL || "/usr/local/bin/kubectl";
export const IMAGE = process.env.PAPERCLIP_HERMES_K8S_IMAGE
  || "docker.io/nousresearch/hermes-agent@sha256:08cb9e4a747055943ab6e7d9c3940c1a622cd032e7bf2f0c63cf9afcb080158a";
export const DEFAULT_MODEL = "claude-sonnet-5-5";
// HERMES_HOME do pod (PVC) e pasta de trabalho fixa (TERMINAL_CWD): é nela que o Hermes procura o HERMES.md.
export const HERMES_HOME = "/opt/data";
export const WORKSPACE = `${HERMES_HOME}/workspace`;
// Modelos Anthropic oferecidos nas listas do dashboard (wizard, agente e plugin).
export const MODELS = [
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2" },
];
// URL do Paperclip vista de dentro dos pods (host precisa ser IP: vira ipBlock na NetworkPolicy). Obrigatória.
// Ordem: env PAPERCLIP_HERMES_K8S_PAPERCLIP_URL (processo do servidor) -> ConfigMap hermes-kubernetes-config, chave paperclipUrl
// (o worker do plugin não herda o env do serviço, então o ConfigMap é a fonte comum).
export const CONFIGMAP = "hermes-kubernetes-config";
export async function paperclipUrl() {
  let raw = str(process.env.PAPERCLIP_HERMES_K8S_PAPERCLIP_URL);
  if (!raw) {
    try { raw = str(await kubectl(["get", "configmap", CONFIGMAP, "-o", "jsonpath={.data.paperclipUrl}"])); } catch {}
  }
  raw = raw.replace(/\/+$/, "");
  if (!raw) throw new Error(`Hermes Kubernetes: defina paperclipUrl no ConfigMap ${CONFIGMAP} (ex.: http://<ip-do-servidor>:3100).`);
  const u = new URL(raw);
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(u.hostname)) throw new Error("Hermes Kubernetes: paperclipUrl precisa usar IP (NetworkPolicy).");
  return { url: raw, host: u.hostname, port: Number(u.port || (u.protocol === "https:" ? 443 : 80)) };
}

const PRIVATE_V4 = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10", "127.0.0.0/8"];

export function str(v) { return typeof v === "string" ? v.trim() : ""; }

export function kubectl(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(KUBECTL, ["--kubeconfig", KUBECONFIG, "-n", NAMESPACE, ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 240_000);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else {
        const msg = err.split("\n").filter((l) => l && !l.includes("level=warning")).join(" ").slice(0, 400);
        reject(new Error(`kubectl ${args[0]} falhou (${code}): ${msg}`));
      }
    });
    child.stdin.end(input ?? "");
  });
}

export function resourceName(agentId) {
  return `hermes-${String(agentId).replace(/[^a-f0-9]/gi, "").toLowerCase().slice(0, 12)}`;
}
export function agentSelector(agentId) { return `paperclip.ing/agent-id=${agentId}`; }

function labelsFor(agentId, companyId) {
  return {
    "app.kubernetes.io/name": "hermes",
    "app.kubernetes.io/managed-by": "hermes-kubernetes",
    "paperclip.ing/agent-id": String(agentId),
    "paperclip.ing/company-id": String(companyId),
  };
}

const START = [
  "/opt/hermes/docker/stage2-hook.sh",
  "mkdir -p \"$TERMINAL_CWD\"",
  "H=/opt/hermes/.venv/bin/hermes",
  "$H config set model.provider anthropic >/dev/null",
  "$H config set model.default \"$HERMES_MODEL\" >/dev/null",
  "($H config unset model.base_url >/dev/null 2>&1 || true)",
  "$H config set updates.check false >/dev/null",
  "$H config set security.allow_lazy_installs false >/dev/null",
  "exec /opt/hermes/docker/main-wrapper.sh gateway run",
].join(" && ");

function manifests({ name, agentId, companyId, apiServerKey, anthropicKey, model, replicas, pc }) {
  const labels = labelsFor(agentId, companyId);
  const selector = { "app.kubernetes.io/name": "hermes", "paperclip.ing/agent-id": String(agentId) };
  const checksum = createHash("sha256").update(`${anthropicKey}\n${apiServerKey}`).digest("hex").slice(0, 16);
  return { apiVersion: "v1", kind: "List", items: [
    { apiVersion: "v1", kind: "Secret", metadata: { name, labels }, type: "Opaque",
      stringData: { API_SERVER_KEY: apiServerKey, ANTHROPIC_API_KEY: anthropicKey } },
    { apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: { name, labels },
      spec: { accessModes: ["ReadWriteOnce"], storageClassName: "local-path", resources: { requests: { storage: "5Gi" } } } },
    { apiVersion: "v1", kind: "Service", metadata: { name, labels },
      spec: { type: "NodePort", externalTrafficPolicy: "Local", selector, ports: [{ name: "api", port: 8642, targetPort: 8642 }] } },
    { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name, labels },
      spec: { podSelector: { matchLabels: selector }, policyTypes: ["Ingress", "Egress"],
        // Ingress vazio: só o próprio node (Paperclip em 127.0.0.1 e as probes do kubelet) alcança a API.
        // Com externalTrafficPolicy Local o IP de origem da rede é preservado, então outros hosts e pods são bloqueados.
        ingress: [],
        egress: [
          { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
                   podSelector: { matchLabels: { "k8s-app": "kube-dns" } } }],
            ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }] },
          { to: [{ ipBlock: { cidr: "0.0.0.0/0", except: PRIVATE_V4 } }], ports: [{ protocol: "TCP", port: 443 }] },
          { to: [{ ipBlock: { cidr: `${pc.host}/32` } }], ports: [{ protocol: "TCP", port: pc.port }] },
        ] } },
    { apiVersion: "apps/v1", kind: "StatefulSet", metadata: { name, labels },
      spec: { replicas, serviceName: name, selector: { matchLabels: selector },
        persistentVolumeClaimRetentionPolicy: { whenDeleted: "Retain", whenScaled: "Retain" },
        template: {
          metadata: { labels, annotations: { "hermes-kubernetes.arretadobit.com/config-checksum": checksum } },
          spec: {
            automountServiceAccountToken: false, enableServiceLinks: false, shareProcessNamespace: true,
            terminationGracePeriodSeconds: 30,
            securityContext: { runAsNonRoot: true, runAsUser: 10000, runAsGroup: 10000, fsGroup: 10000,
              seccompProfile: { type: "RuntimeDefault" } },
            containers: [{
              name: "hermes", image: IMAGE, imagePullPolicy: "IfNotPresent",
              command: ["/bin/sh", "-c", START],
              env: [
                { name: "HERMES_HOME", value: HERMES_HOME },
                { name: "TERMINAL_CWD", value: WORKSPACE },
                { name: "HERMES_MODEL", value: model },
                { name: "API_SERVER_ENABLED", value: "true" },
                { name: "API_SERVER_HOST", value: "0.0.0.0" },
                { name: "API_SERVER_PORT", value: "8642" },
                { name: "API_SERVER_KEY", valueFrom: { secretKeyRef: { name, key: "API_SERVER_KEY" } } },
                { name: "ANTHROPIC_API_KEY", valueFrom: { secretKeyRef: { name, key: "ANTHROPIC_API_KEY" } } },
              ],
              ports: [{ containerPort: 8642, name: "api" }],
              securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
              resources: { requests: { cpu: "250m", memory: "512Mi" }, limits: { cpu: "2", memory: "2Gi" } },
              readinessProbe: { httpGet: { path: "/health", port: 8642 }, periodSeconds: 5, failureThreshold: 3 },
              livenessProbe: { httpGet: { path: "/health", port: 8642 }, initialDelaySeconds: 120, periodSeconds: 30 },
              volumeMounts: [{ name: "data", mountPath: "/opt/data" }, { name: "tmp", mountPath: "/tmp" }],
            }],
            volumes: [{ name: "data", persistentVolumeClaim: { claimName: name } }, { name: "tmp", emptyDir: {} }],
          },
        } } },
  ] };
}

export async function readApiServerKey(name) {
  try {
    const out = await kubectl(["get", "secret", name, "-o", "jsonpath={.data.API_SERVER_KEY}"]);
    const v = Buffer.from(out.trim(), "base64").toString("utf8");
    return v.length >= 16 ? v : null;
  } catch { return null; }
}

// Cria/atualiza todos os recursos do agente (replicas 1). Não espera.
export async function applyHermes({ agentId, companyId, anthropicKey, model }) {
  if (!anthropicKey) throw new Error("Hermes Kubernetes: chave Anthropic não configurada.");
  if (/[\r\n]/.test(anthropicKey)) throw new Error("Hermes Kubernetes: a chave Anthropic contém quebra de linha.");
  const name = resourceName(agentId);
  const pc = await paperclipUrl();
  const apiServerKey = (await readApiServerKey(name)) || randomBytes(32).toString("base64url");
  await kubectl(["apply", "-f", "-"], JSON.stringify(manifests({
    name, agentId, companyId, apiServerKey, anthropicKey, model: str(model) || DEFAULT_MODEL, replicas: 1, pc })));
  return name;
}

export async function nodePort(name) {
  try {
    const p = (await kubectl(["get", "service", name, "-o", "jsonpath={.spec.ports[0].nodePort}"])).trim();
    return /^\d+$/.test(p) ? p : null;
  } catch { return null; }
}

export async function healthy(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch { return false; }
}

export async function isReady(name) {
  try {
    const r = (await kubectl(["get", "statefulset", name, "-o", "jsonpath={.status.readyReplicas}"])).trim();
    if (r !== "1") return false;
  } catch { return false; }
  const port = await nodePort(name);
  return port ? healthy(port) : false;
}

export async function waitHealthy(port, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await healthy(port)) return true;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

export async function exists(name) {
  try { await kubectl(["get", "statefulset", name, "-o", "name"]); return true; } catch { return false; }
}

export async function scale(name, replicas) {
  await kubectl(["scale", `statefulset/${name}`, `--replicas=${replicas}`]);
}

export async function podCount(agentId) {
  const out = await kubectl(["get", "pods", "-l", agentSelector(agentId), "-o", "name"]);
  return out.split("\n").filter(Boolean).length;
}

export async function envValue(name, key) {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error(`variável inválida: ${key}`);
  try {
    return (await kubectl(["get", "statefulset", name, "-o",
      `jsonpath={.spec.template.spec.containers[0].env[?(@.name=="${key}")].value}`])).trim();
  } catch { return ""; }
}

// pairs: ["CHAVE=valor", ...] numa única mudança (um rollout só).
export async function setEnv(name, pairs) {
  await kubectl(["set", "env", `statefulset/${name}`, "-c", "hermes", ...pairs]);
}

export async function currentModel(name) { return envValue(name, "HERMES_MODEL"); }

export async function setModel(name, model) { await setEnv(name, [`HERMES_MODEL=${model}`]); }

export async function deleteAll(agentId) {
  await kubectl(["delete", "statefulset,service,secret,networkpolicy,persistentvolumeclaim",
    "-l", agentSelector(agentId), "--wait=false", "--ignore-not-found"]);
}

export async function remaining(agentId) {
  const out = await kubectl(["get", "statefulset,service,secret,networkpolicy,persistentvolumeclaim,pods",
    "-l", agentSelector(agentId), "-o", "name"]);
  return out.split("\n").filter(Boolean).length;
}
