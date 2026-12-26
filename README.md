# paperclip-hermes-kubernetes

Made by [arretadobit.com](https://arretadobit.com)

Run [Hermes Agent](https://github.com/NousResearch/hermes-agent) in Kubernetes, one isolated, persistent pod per
[Paperclip](https://github.com/paperclipai/paperclip) agent, fully managed from the Paperclip dashboard.

> **Experimental.** Tested with Paperclip 2026.1207.0 (no core patches) on k3s, image `nousresearch/hermes-agent` v1.0.2.
> Paperclip's plugin API is alpha: test every Paperclip upgrade before rolling it out.
>
> Community project. Not affiliated with Nous Research or Paperclip.

One package, two roles:
- **Adapter** "Hermes Kubernetes" (type id `hermes_kubernetes`): extends Paperclip's built-in Hermes Gateway adapter and finds the agent's pod.
- **Lifecycle plugin** "Hermes Kubernetes" (plugin id `arretadobit.hermes-kubernetes`): creates, pauses, resumes and deletes the pod as the agent changes state.

## What it does

| Paperclip dashboard | Kubernetes |
|---|---|
| New Agent → Hermes Kubernetes → Finish setup | Secret, PVC, NodePort Service, NetworkPolicy and StatefulSet are created; the agent becomes ready when Hermes answers `/health` |
| Assign a task | The adapter calls the Hermes Gateway API (`/v1/runs`) and drops the run-scoped Paperclip JWT into the pod as a 0600 file (removed after the run); Hermes comments and closes the task itself |
| Edit the agent's SOUL.md / HERMES.md / USER.md fields | Written into the pod before the next run (see [Hermes files](#hermes-files)) |
| Hermes changes its own memory or skills during a run | The diff goes to the run log and, as a comment, to the task |
| Pause / Resume | StatefulSet scaled to 0 / 1. Hermes memory lives on the PVC and survives |
| Terminate | Everything is deleted (keep the PVC with the plugin option `keepDataOnTerminate`) |

Pod hardening: runs as non-root (UID 10000), namespace enforces Pod Security `restricted`, NetworkPolicy allows only
DNS, HTTPS to public addresses, and the Paperclip API port. Ingress to the Hermes API is limited to the node itself
(Paperclip on `127.0.0.1` and kubelet probes): the NodePort uses `externalTrafficPolicy: Local`, so other hosts and
other pods are blocked.

## Requirements
- Paperclip running on the same host as a Kubernetes node (the adapter talks to the pod via `127.0.0.1:<NodePort>`;
  the Hermes Gateway adapter refuses plain HTTP to non-loopback hosts). Tested with kube-proxy in iptables mode.
- `kubectl` on the Paperclip host (`/usr/local/bin/kubectl`, or set `PAPERCLIP_HERMES_K8S_KUBECTL`).
- Pods must reach the Paperclip API (e.g. a firewall rule allowing the pod CIDR to the Paperclip port).
- An Anthropic API key.

## Install (from npm, nothing to build)
Package: [`@arretadobit/paperclip-hermes-kubernetes`](https://www.npmjs.com/package/@arretadobit/paperclip-hermes-kubernetes).
Run the shell steps on the Paperclip host, with cluster-admin `kubectl`.

**1. Cluster objects** (namespace, ServiceAccount, RBAC, ConfigMap). Use the Paperclip host IP as seen from pods; it must be an IP,
because it becomes the NetworkPolicy egress rule:
```sh
PAPERCLIP_IP=10.0.0.5   # your Paperclip host
curl -fsSL https://unpkg.com/@arretadobit/paperclip-hermes-kubernetes/k8s/base.yaml \
  | sed "s#http://PAPERCLIP_IP:3100#http://${PAPERCLIP_IP}:3100#" | kubectl apply -f -
```

**2. Kubeconfig** for the plugin, owned by the user that runs Paperclip (here `paperclip`):
```sh
NS=hermes-kubernetes; DIR=/home/paperclip/.paperclip/hermes-kubernetes
TOKEN=$(kubectl -n $NS get secret hermes-kubernetes-token -o jsonpath='{.data.token}' | base64 -d)
CA=$(kubectl -n $NS get secret hermes-kubernetes-token -o jsonpath='{.data.ca\.crt}')
SERVER=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')
sudo -u paperclip mkdir -p $DIR
sudo -u paperclip tee $DIR/kubeconfig >/dev/null <<KCFG
apiVersion: v1
kind: Config
clusters: [{name: k8s, cluster: {server: $SERVER, certificate-authority-data: $CA}}]
users: [{name: hermes-kubernetes, user: {token: $TOKEN}}]
contexts: [{name: hermes-kubernetes, context: {cluster: k8s, user: hermes-kubernetes, namespace: $NS}}]
current-context: hermes-kubernetes
KCFG
sudo chmod 600 $DIR/kubeconfig; unset TOKEN CA
```

**3. Plugin:** Settings → System plugins → Install system plugin → `@arretadobit/paperclip-hermes-kubernetes`.

**4. Adapter:** Settings → Adapters → Install Adapter → npm package → `@arretadobit/paperclip-hermes-kubernetes`.

**5. Anthropic key**, either:
- Settings → System plugins → Hermes Kubernetes → Configure → pick a company secret, **or**
- a Secret in the namespace (typed, not stored in shell history):
  ```sh
  read -rs KEY && kubectl -n hermes-kubernetes create secret generic hermes-kubernetes-anthropic \
    --from-file=ANTHROPIC_API_KEY=<(printf %s "$KEY"); unset KEY
  ```

**6. Agent:** New Agent → **Hermes Kubernetes** → Run test → Finish setup. The pod is created when setup finishes (about 1 min).
Leave **Environment** as *Local*: it is where Paperclip runs the adapter (which must reach the pod on `127.0.0.1`);
Hermes itself always runs in the cluster.

**Upgrade:** install the package again from the same two screens (plugin and adapter).

<details>
<summary>Install from a local checkout (development only)</summary>

```sh
npm install                      # resolves the Paperclip packages
```
- Adapter: Settings → Adapters → Install Adapter → Local path → this directory.
- Plugin (an instance admin approves the CLI login in the dashboard):
  ```sh
  paperclipai auth login --instance-admin --no-browser
  paperclipai plugin install --local <this-directory>
  paperclipai auth revoke-current
  ```
</details>

## Releasing
Tag `vX.Y.Z` matching `package.json` and push it: [`.github/workflows/publish.yml`](.github/workflows/publish.yml) publishes to npm
via trusted publishing (OIDC, no token) with provenance.

## Configuration

| Where | Setting | Default |
|---|---|---|
| Plugin (dashboard) | Anthropic API key (secret) | falls back to Secret `hermes-kubernetes-anthropic` |
| Plugin (dashboard) | Default model | `claude-sonnet-5-5` |
| Plugin (dashboard) | Keep disk on terminate | off |
| Agent (dashboard) | Model, session key strategy, timeout, extra instructions | |
| Agent (dashboard) | SOUL.md, HERMES.md, initial USER.md, report changes | empty, empty, empty, on |
| Agent (dashboard) | MCP servers (`mcpServers`) | none |
| ConfigMap `hermes-kubernetes-config` | `paperclipUrl` (required) | |
| Env (Paperclip server) | `PAPERCLIP_HERMES_K8S_NAMESPACE`, `PAPERCLIP_HERMES_K8S_KUBECONFIG`, `PAPERCLIP_HERMES_K8S_KUBECTL`, `PAPERCLIP_HERMES_K8S_IMAGE` | `hermes-kubernetes`, `~/.paperclip/hermes-kubernetes/kubeconfig`, `/usr/local/bin/kubectl`, pinned digest |
| Env (Paperclip server) | `PAPERCLIP_HERMES_K8S_CPU_REQUEST`: CPU reserved per agent pod (the limit stays at 2 cores); older pods are updated on their next run | `10m` |

Plugin workers do not inherit the server environment, which is why `paperclipUrl` lives in a ConfigMap.

## Hermes files
Hermes builds its system prompt from its own files, so the agent's role belongs there, not in a per-run prompt.
The adapter maps agent fields in the dashboard to those files in the pod:

| Field | File in the pod | Loaded | Who writes it |
|---|---|---|---|
| SOUL.md | `/opt/data/SOUL.md` | always, first block, cached | the dashboard, on every run (empty field = leave the pod's file alone) |
| HERMES.md | `/opt/data/workspace/HERMES.md` | every session (it is Hermes' working directory, `TERMINAL_CWD`) | the dashboard, on every run (empty = leave it) |
| USER.md (initial) | `/opt/data/memories/USER.md` | always | the dashboard only while the file is empty; then Hermes keeps it |
| (none) | `/opt/data/memories/MEMORY.md` | always | Hermes only |
| (none) | `/opt/data/skills/**/SKILL.md` | index always, body on demand | Hermes (it creates and improves skills); bundled skills ship with the image |
| Instructions | none: sent with each run | every call, outside the prompt cache | the dashboard |

With **report changes** on (default), the adapter compares MEMORY.md, USER.md, SOUL.md, HERMES.md and the skills before and
after each run. Anything Hermes added, removed or rewrote goes to the run log and is posted as a comment on the task,
so a wrong "fact" in memory gets noticed and fixed.

Pods created by an older version get the working directory on their next run (one rollout, about 1 min).

### Internet access (egress)

Each agent has an **Internet access** setting in Harness/Runtime:

| Mode | What the pod can reach |
|---|---|
| Open (default) | any public HTTPS host, plus DNS (previous behavior) |
| Allowlist | Anthropic, Paperclip and the hosts listed in **Allowed hosts** |
| Blocked | Anthropic and Paperclip only |

In the restricted modes the agent pod has no route to the internet and no DNS. It reaches only its own egress proxy
(a small StatefulSet `<agent>-egress` running on the same Hermes image) and the Paperclip API. The proxy accepts HTTPS
`CONNECT` to listed hosts and ports only; it does not decrypt traffic. Plain HTTP is refused. Every attempt is logged,
and the **Rede** section of the Hermes tab shows the blocked ones. Unexpected hosts there can mean a document or page
tried to steer the agent.

Allowed hosts, one per line: `sheets.googleapis.com`, `*.example.com` (subdomains), `192.168.1.50:8080`, `10.0.0.0/24`.
The default port is 443. List changes apply immediately. Changing the mode restarts the pod, so a save during a run waits
for the next run.

Saving the agent in the dashboard also writes SOUL.md and HERMES.md to the running pod right away. You don't have to
wait for the next run.

### Time zone

Pick the agent's time zone in Harness/Runtime (**Fuso horário do agente**). The plugin sets `HERMES_TIMEZONE` and `TZ`
in the pod, so the date Hermes puts in its prompt, scheduled jobs (`hermes cron`) and commands such as `date` follow
that zone. Without a choice the pod keeps the server clock (UTC). Changing it restarts the pod.

### Talking to the agent on Slack

Hermes ships a Slack adapter that uses **Socket Mode**: the pod opens an outbound WebSocket to Slack, so nothing on
your network is exposed and no public URL is needed. Each agent is its own Slack app (bot).

1. Create a Slack app from a manifest (api.slack.com/apps → Create New App → From a manifest). Generate one with
   `hermes slack manifest --name <Agent> --no-assistant` inside the pod. Remove `features.slash_commands` if several
   agents will share a workspace.
2. Create an app-level token with the `connections:write` scope (`xapp-…`) and install the app to get the bot token
   (`xoxb-…`).
3. Store both as Paperclip secrets and bind them as **environment variables** of the agent (Secrets & variables):
   `SLACK_APP_TOKEN` and `SLACK_BOT_TOKEN`. An "API access" binding alone does not reach the pod.
4. In Harness/Runtime set **Conversa pelo Slack** to on, add the Slack member IDs allowed to talk to the agent
   (empty means Hermes ignores everyone) and, optionally, a channel ID for messages the agent sends on its own.
5. Optionally list channel IDs where the agent needs no mention: there it reads and answers every message from the
   allowed users. Elsewhere in channels it only answers when @mentioned; direct messages never need a mention.

Paperclip hands secrets to the adapter only during a run, so the tokens reach the pod at the start of the next run
(the adapter stores them in the Secret `<agent>-slack` and restarts the pod once). After that, changes to the allowed
users, the channels or turning Slack off apply on save. When Slack is on, `slack.com` and `*.slack.com` are allowed
automatically in the restricted internet modes. The **Slack** section of the Hermes tab shows whether the bot is
connected, who may talk to it, where no mention is needed, and the adapter's Slack log.

Slack conversations happen inside Hermes, not in Paperclip: they do not create issues and their model usage does not
show in Paperclip's costs. Hermes' memory is shared, so what the agent learns on Slack is there in the next task.

### Pod environment variables

`podEnv` (Harness/Runtime) lists names of the agent's Secrets & variables that stay available inside the pod all the time, not only during Paperclip runs. Use it when the agent needs a credential while chatting on Slack, for example a scoped Paperclip agent key (`PAPERCLIP_API_KEY`) and the Paperclip URL (`PAPERCLIP_API_URL`). Values reach the adapter on the next run, are stored in the Secret `<agent>-env` and loaded with `envFrom`; the pod restarts when they change. Names used by the adapter itself (Slack, Hermes, API server, model keys, proxy, time zone) are refused.

### MCP servers

List HTTP MCP servers in Harness/Runtime (**Servidores MCP**), one per line:

```
<name> <url> [TOKEN_VARIABLE] [include=tool1,tool2 | exclude=tool1,tool2]
wiki https://wiki.example.com/_mcp WIKI_API_TOKEN include=search,get_page
```

- `TOKEN_VARIABLE` is the name of an environment variable bound in the agent's Secrets & variables. Its value is sent
  as `Authorization: Bearer <value>`. Like the Slack tokens, it reaches the pod at the start of the next run; later
  saves reuse the stored value.
- `include` / `exclude` limit which of the server's tools the agent gets (Hermes tool filter). Prefer `include`, so
  tools the server adds later stay off until you list them.
- The servers are written to Hermes' **managed scope**: a read-only Secret volume (`<agent>-mcp`, `<agent>-env`) mounted at
  `/etc/hermes-managed` and pointed to by `HERMES_MANAGED_DIR`. Hermes merges it over `config.yaml` and refuses to
  change managed keys, so the agent cannot add, redirect or widen these servers by itself.
- In the restricted internet modes each server's host is allowed automatically.
- The token is readable inside the pod (the agent has a shell), so give each agent a token with only the permissions
  it needs, read-only where possible. Removing all lines removes the volume, the variable and the Secret.

### Voice messages (speech-to-text)

Set **Transcrição de áudio** in Harness/Runtime to an OpenAI-compatible transcription server, such as
[Speaches](https://github.com/speaches-ai/speaches) running in the same cluster:

```
<url> <model> [language]
http://speaches.stt.svc:8000/v1 Systran/faster-whisper-small pt
```

- Voice messages the agent receives (for example Slack audio clips) are sent only to that server. It goes into the
  managed scope (see MCP servers), so the agent cannot switch to a cloud provider by itself.
- The pod must be able to reach the server: in the cluster, add a NetworkPolicy that allows egress from the Hermes
  pods to it. For now this works in the open internet mode only: in the restricted modes the egress proxy accepts
  HTTPS only, so a plain-HTTP server inside the cluster is not reachable.
- Applied on the next run (restarts the pod). Leaving it empty removes it.

### Switching tools off

Set **Ferramentas desligadas** in Harness/Runtime to the Hermes toolsets the agent must not have, separated by commas:

```
web, search, x_search, browser, delegation
```

- They go into `agent.disabled_toolsets` in the managed scope (see MCP servers), so the agent cannot turn them back
  on by itself. Useful to keep an agent from searching the web, driving a browser or starting subagents, and to
  route that work to another agent instead.
- Unknown names are ignored by Hermes; names with invalid characters are dropped and logged.
- Applied on the next run (restarts the pod). Leaving it empty removes it.

### Secrets

Secrets the plugin writes (`<agent>`, `<agent>-slack`, `<agent>-mcp`) are applied with server-side apply and base64 `data`. A
client-side `kubectl apply` would keep a full copy of the object, values included, in the
`kubectl.kubernetes.io/last-applied-configuration` annotation, visible in `kubectl describe`. The plugin also removes
that annotation from Secrets written by earlier versions when it updates them. To clean all of them at once:
`kubectl -n hermes-kubernetes annotate secret --all kubectl.kubernetes.io/last-applied-configuration-`.

### The "Hermes" tab and history

The plugin adds a **Hermes** tab to the agent page. It reads the pod live, so it shows what Hermes knows now,
not only what was configured:

- **Identidade / Regras**: the current SOUL.md and HERMES.md.
- **Memória / Perfil**: MEMORY.md and USER.md entry by entry, with how much of Hermes' character limit is used.
- **Rede / Slack**: internet access in effect and blocked attempts; Slack connection status.
- **Skills**: skills Hermes created or changed, and the bundled ones; click one to read it.
- **Histórico**: one version per run, labelled with the task. Each version says who changed things (Hermes, or the
  dashboard via Paperclip) and shows the exact diff.

The history is a git repository inside the pod (`/opt/data/.paperclip-history`, separate from any `.git`), on the
same disk as the memory. It tracks SOUL.md, HERMES.md, `memories/` and `skills/` (without Hermes' internal skill
metadata). Hermes' own skill ledger (`hermes curator`) keeps working as before.

The adapter also lists the pod's skills on the agent's Skills screen (read-only: Hermes manages its own skills).

The pod's disk is deleted when the agent is terminated, unless **Keep the disk when the agent is terminated** is on in
the plugin settings. Turn it on for agents whose memory matters.

## Files
- `index.js`: adapter.
- `dist/manifest.js`, `dist/worker.js`: lifecycle plugin and the data behind the Hermes tab.
- `dist/ui/index.js`: the Hermes tab (plain ESM, no build step).
- `egress.js`, `egress-proxy.py`: per-agent egress proxy and network policies.
- `slack.js`: Slack connection (tokens Secret, environment, status).
- `mcp.js, podenv.js`: MCP servers in Hermes' managed scope (Secret volume, tokens, tool filters).
- `pod-files.js`: reads the pod's Hermes files, skills and history; writes the history.
- `k8s.js`: shared Kubernetes code (manifests, kubectl wrapper).
- `k8s/base.yaml`: namespace, ServiceAccount, Role/RoleBinding, ConfigMap.
- `.github/workflows/publish.yml`: npm release on tag.

## Known limitations
- A plugin with `agentLifecycle` is attached to **every** agent created after it is installed. For non-Hermes agents it only
  acknowledges, but if the plugin is disabled, new agents get stuck in "preparing".
- Agents created before the plugin was installed have no lifecycle: delete their resources by hand
  (`kubectl delete sts,svc,secret,pvc,netpol -l paperclip.ing/agent-id=<id>`).
- Local (non-npm) plugin installs need the admin CLI approval on every upgrade.
- Why a plugin at all: Paperclip's New Agent wizard shows credential fields only for built-in adapters, so an external adapter
  cannot receive a key during setup. Keeping the key in the plugin works around that.

## License
MIT
