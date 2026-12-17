# Kubernetes

A Helm chart installs the control plane, agents, or both. It lives in [`deploy/helm/vantageprobe`](../deploy/helm/vantageprobe) and is published with each release as an OCI chart next to the container images.

```sh
helm install vantageprobe oci://ghcr.io/vantageprobe/charts/vantageprobe --version 1.2.3 \
  --namespace vantageprobe --create-namespace -f values.yaml
```

Replace `1.2.3` with the release you want. The chart's default image tag is its own release version, so a chart and the images it starts always match.

## Try it out

One cluster, a control plane with its own Postgres, and one agent:

```yaml
# values.yaml
secrets:
  ADMIN_PASSWORD: choose-something-long
  SECRETS_KEY: <openssl rand -hex 32>
  BOOTSTRAP_AGENT_TOKEN: <any long random string>
postgresql:
  enabled: true
  auth:
    password: <anything>
agents:
  - name: cluster
    site: lab
    token: <the same string as BOOTSTRAP_AGENT_TOKEN>
```

`helm test vantageprobe -n vantageprobe` asks the control plane whether it is ready: the database answers and the evidence store passes a write, read and delete. Then open the web interface with `kubectl port-forward svc/vantageprobe-controlplane 8080:8080 -n vantageprobe`.

The bundled Postgres has no replication and no backups. It is for trying VantageProbe out; for anything you depend on, use a database that is managed or highly available and set `secrets.DATABASE_URL`. The database role must be able to create roles, because the control plane sets up team isolation with one (see [Operations](operations.md#database-availability)). To run the control plane as a role that owns nothing instead, also set `secrets.DATABASE_ADMIN_URL` to the owner (used for migrations only) and follow [Running as a least-privileged role](operations.md#running-as-a-least-privileged-role).

## Run it for real

```yaml
controlplane:
  replicas: 3
config:
  PUBLIC_URL: https://vantageprobe.example.com
  S3_ENDPOINT: https://s3.example.com
  S3_BUCKET: vantageprobe
existingSecret: vantageprobe-secrets      # DATABASE_URL, ADMIN_PASSWORD, SECRETS_KEY, S3_ACCESS_KEY, S3_SECRET_KEY
persistence:
  data:
    accessMode: ReadWriteMany
ingress:
  enabled: true
  className: nginx
  hosts:
    - host: vantageprobe.example.com
      paths:
        - path: /
  tls:
    - secretName: vantageprobe-tls
      hosts: [vantageprobe.example.com]
```

- **Several replicas** need evidence in an S3-compatible bucket (`config.S3_ENDPOINT`) and a tests volume that every pod can write (`ReadWriteMany`). The chart refuses to render with more than one replica and neither. One replica is elected leader for the scheduler; see [Architecture](architecture.md#object-storage-and-several-replicas). Keep `controlplane.replicas` times `DB_POOL_MAX` under Postgres' `max_connections`.
- **Secrets** go in `secrets:` (the chart creates a Secret) or in an `existingSecret` that something else manages, with the same key names. Only the documented keys are accepted, so a misspelt name is an error rather than a setting that does nothing.
- **`SECRETS_KEY` is never generated.** A key that changed whenever the chart is rendered again would orphan everything encrypted with the old one, and GitOps tools render without asking the cluster. Set it once and keep a copy.
- **Every other setting** in [Configuration](configuration.md) goes under `config:`, one environment variable each.
- **Evidence uploads** can be large (`MAX_ARTIFACT_MB`, 200 by default). Raise your ingress controller's request body limit to match.
- **Volumes are kept** when the release is uninstalled (`helm.sh/resource-policy: keep`), because they hold evidence and the tests repository. Delete them yourself when you are sure.

## Agents

Each entry under `agents:` is one agent:

```yaml
agents:
  - name: hq
    site: hq
    tokenSecret: { name: vantageprobe-agent-tokens, key: hq }
  - name: edge
    site: edge
    token: syn_...
    browserSlots: 4
```

- **One pod, one identity.** The token is what makes an agent an agent, so each agent is a Deployment with exactly one pod and its own token (create it under Agents → Add agent). Two pods with one token would be one agent twice. The rollout strategy is `Recreate`, so a new pod starts only after the old one has stopped.
- **Raw sockets and a browser.** Agents run as uid 1001 with every capability dropped except `NET_RAW` (ping and traceroute), and get a memory-backed `/dev/shm` for Chromium (`agentDefaults.shmSize`). The agent program holds `NET_RAW` as a file capability, which a process only gains when `allowPrivilegeEscalation` is true, so the chart sets it with the capability; the image has no setuid programs, so nothing else can gain anything. `agentDefaults.netRaw: false` withholds the capability (and sets `allowPrivilegeEscalation: false`) on clusters that forbid it; ping and traceroute checks then fail.
- **Chromium's sandbox.** Chromium's own sandbox needs user namespaces, which the runtime's default seccomp profile (`agentDefaults.seccompProfile: {type: RuntimeDefault}`) refuses, so by default browsers run without it and the Agents page says so. To keep it, copy `deploy/agent-seccomp.json` to each node's kubelet seccomp folder (`/var/lib/kubelet/seccomp/vantageprobe/agent-seccomp.json`, for example with a DaemonSet or your node image) and set `agentDefaults.seccompProfile: {type: Localhost, localhostProfile: vantageprobe/agent-seccomp.json}`. `agentDefaults.browserSandbox` is `auto` (use it when it works), `on` (fail rather than run without it) or `off`. Nodes that forbid unprivileged user namespaces (Ubuntu 24.04's AppArmor default) keep it off whatever the profile; see [Security](security.md#the-agent-container).
- **Ready means connected.** An agent pod is ready while it has reached the control plane in the last three minutes. There is no liveness probe, because restarting an agent does not help when the control plane is what is away.

### Agents in many places

To run agents at many places, install the chart in each cluster with the control plane switched off and pointed at the one that is running:

```yaml
controlplane:
  enabled: false
agentDefaults:
  controlUrl: https://vantageprobe.example.com
agents:
  - name: frankfurt
    site: frankfurt
    token: syn_...
```

Agents only call out, so the control plane's address is the only thing each cluster needs to reach. See [Vantage points](vantage-points.md) for how locations appear on the map.

## Values

`helm show values oci://ghcr.io/vantageprobe/charts/vantageprobe --version 1.2.3` lists every setting with its default and a comment. The chart validates them when it renders: unknown names, wrong types and combinations that cannot work are refused with a message that names the setting to change.

| Area | Settings |
|---|---|
| Images | `image.registry`, `image.owner`, `image.tag`, `image.pullPolicy`, `imagePullSecrets` |
| Control plane | `controlplane.replicas`, `.resources`, `.nodeSelector`, `.tolerations`, `.affinity`, `.topologySpreadConstraints`, `.securityContext`, `.extraEnv`, `.extraVolumes` |
| Exposure | `service.*`, `ingress.*`, `podDisruptionBudget.minAvailable` |
| Settings | `config` (plain), `secrets` (sensitive), `existingSecret` |
| Storage | `persistence.artifacts.*`, `persistence.data.*` (`size`, `storageClass`, `accessMode`, `existingClaim`) |
| Database | `postgresql.enabled`, `postgresql.auth.*`, `postgresql.persistence.*` |
| Agents | `agents[]`, `agentDefaults.*` |

## Upgrading

`helm upgrade` with the new `--version`. Migrations run when the control plane starts, as described in [Operations](operations.md#upgrading); take a backup first. A change to `config` or `secrets` restarts the control plane pods, because the chart records a checksum of both on the pod.
