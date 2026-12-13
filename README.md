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
| Pause / Resume | StatefulSet scaled to 0 / 1. Hermes memory lives on the PVC and survives |
| Terminate | Everything is deleted (keep the PVC with the plugin option `keepDataOnTerminate`) |

Pod hardening: runs as non-root (UID 10000), namespace enforces Pod Security `restricted`, NetworkPolicy allows only
DNS, HTTPS to public addresses, and the Paperclip API port.

## Requirements
- Paperclip running on the same host as a Kubernetes node (the adapter talks to the pod via `127.0.0.1:<NodePort>`;
  the Hermes Gateway adapter refuses plain HTTP to non-loopback hosts). Tested with kube-proxy in iptables mode.
- `kubectl` on the Paperclip host.
- Pods must reach the Paperclip API (e.g. a firewall rule allowing the pod CIDR to the Paperclip port).
- An Anthropic API key.

## Install
Package: [`@arretadobit/paperclip-hermes-kubernetes`](https://www.npmjs.com/package/@arretadobit/paperclip-hermes-kubernetes)

1. **Cluster objects.** Get [`k8s/base.yaml`](k8s/base.yaml), set `paperclipUrl` (the Paperclip URL as seen from pods;
   the host **must be an IP**, it becomes the NetworkPolicy egress rule), then:
   ```sh
   kubectl apply -f base.yaml
   ```
2. **Kubeconfig** for the `hermes-kubernetes` ServiceAccount (token in Secret `hermes-kubernetes-token`) at
   `~/.paperclip/hermes-kubernetes/kubeconfig` of the user running Paperclip, mode 600, default namespace `hermes-kubernetes`.
3. **Plugin:** Settings → System plugins → Install system plugin → `@arretadobit/paperclip-hermes-kubernetes`.
4. **Adapter:** Settings → Adapters → Install Adapter → npm package → `@arretadobit/paperclip-hermes-kubernetes`.
5. **Anthropic key**, either:
   - Settings → System plugins → Hermes Kubernetes → Configure → pick a company secret, **or**
   - a Secret `hermes-kubernetes-anthropic` with key `ANTHROPIC_API_KEY` in the namespace.
6. New Agent → **Hermes Kubernetes** → Run test → Finish setup.

Upgrades: reinstall the package from the same screens (plugin and adapter).

<details>
<summary>Install from a local checkout (development)</summary>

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
| ConfigMap `hermes-kubernetes-config` | `paperclipUrl` (required) | |
| Env (Paperclip server) | `PAPERCLIP_HERMES_K8S_NAMESPACE`, `PAPERCLIP_HERMES_K8S_KUBECONFIG`, `PAPERCLIP_HERMES_K8S_KUBECTL`, `PAPERCLIP_HERMES_K8S_IMAGE` | `hermes-kubernetes`, `~/.paperclip/hermes-kubernetes/kubeconfig`, `/usr/local/bin/kubectl`, pinned digest |

Plugin workers do not inherit the server environment, which is why `paperclipUrl` lives in a ConfigMap.

## Files
- `index.js`: adapter.
- `dist/manifest.js`, `dist/worker.js`: lifecycle plugin.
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
