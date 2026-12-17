# Secrets kept outside VantageProbe

A team secret normally holds a value that VantageProbe stores encrypted (see *Secrets* in [checks.md](checks.md)). A secret can instead name **where the value lives**: a vault, a cloud secret store, or a file on the agent. VantageProbe then keeps only the provider and a reference, and the **agent fetches the value each time a run needs it**, with credentials the agent holds itself. The value is used for that run and removed from the result before it leaves the agent. VantageProbe never stores it and the control plane never sees it.

Tests do not change: a check or browser test still says `{{secret.NAME}}` (or reads `process.env.VANTAGEPROBE_SECRET_NAME`). Whether the value is stored or fetched is the secret's business.

Add one under **Settings, Secrets, Fetch from another system**, or with the API:

```
PUT /api/v1/org/secrets/DB_PASSWORD
{"provider": "vault", "reference": {"path": "app/db", "field": "password"}}
```

## What a reference is, and is not

A reference names a secret, never a server. Which server the agent talks to comes from the **agent's own environment**, so someone who can edit references cannot send the agent's credentials to a host of their choosing. Paths must be plain and relative. A run whose secret cannot be fetched fails and says which secret and which system, never the value; a wrong credential, a missing secret and an unreachable store read differently.

Because a browser test is code, the agent does not pass its own credentials (`AGENT_TOKEN` and the variables below) to the tests it runs.

## Providers

Set these on the agent (container environment, systemd unit, Helm values). `…_FILE` variants read the value from a file, which suits mounted secrets. Extra certificate authorities for any store: `VANTAGEPROBE_SECRETS_CA_FILE`.

| Provider | Reference | The agent needs |
|---|---|---|
| `file` | `path`, optional `json_key` | A file under `VANTAGEPROBE_SECRETS_DIR` (default `/run/secrets`). Symlinks that leave the directory are refused. |
| `env` | `variable`, optional `json_key` | Reads `VANTAGEPROBE_EXT_<variable>` on the agent, and nothing else, so a reference cannot read the agent's own credentials. |
| `vault` (HashiCorp Vault) | `path`, optional `mount` (default `secret`), `field`, `kv_version` (1 or 2, default 2), `version` | `VAULT_ADDR`, and one way to sign in: `VAULT_TOKEN`, or AppRole (`VAULT_ROLE_ID`, `VAULT_SECRET_ID`), or Kubernetes (`VAULT_K8S_ROLE`, token from the pod). Optional `VAULT_NAMESPACE`, `VAULT_CACERT`, and `VAULT_APPROLE_MOUNT` (default `approle`), `VAULT_K8S_MOUNT` (default `kubernetes`), `VAULT_K8S_TOKEN_FILE` where the auth methods are mounted elsewhere. The login is reused until its lease runs out. |
| `conjur` (CyberArk Conjur) | `variable_id` | `CONJUR_URL`, `CONJUR_ACCOUNT`, `CONJUR_AUTHN_LOGIN`, `CONJUR_AUTHN_API_KEY`. |
| `cyberark_ccp` (Central Credential Provider) | `app_id`, `safe`, `object`, optional `folder`, `field` (default `Content`) | `CCP_URL`; a client certificate with `CCP_CLIENT_CERT` and `CCP_CLIENT_KEY` if the provider asks for one; `CCP_PATH` if the web service is not at `AIMWebService`. |
| `aws` (Secrets Manager) | `secret_id` (name or ARN), optional `region`, `json_key`, `version_stage`, `version_id` | `AWS_REGION` unless the reference gives one, and credentials from the usual places: `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, an ECS or Pod Identity role, IRSA (`AWS_WEB_IDENTITY_TOKEN_FILE`, `AWS_ROLE_ARN`) or an EC2 instance role. |
| `azure` (Key Vault) | `vault` (the name, not a URL), `name`, optional `version`, `json_key` | `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET`, or workload identity (`AZURE_FEDERATED_TOKEN_FILE`), or a managed identity. Sovereign clouds: `AZURE_KEYVAULT_DNS_SUFFIX`, `AZURE_AUTHORITY_HOST`. |
| `gcp` (Secret Manager) | `project`, `secret`, optional `version` (default `latest`), `json_key` | `GOOGLE_APPLICATION_CREDENTIALS` pointing at a service account key, or a Google Cloud service account on the machine. Other credential kinds are not supported. |

`json_key` picks one field when the stored value is a JSON object.

## Limits

- Only agents can read these secrets. Alert channels, workflows and the model connection use values stored in VantageProbe and say so when one of them names a secret kept elsewhere.
- Fetched values are removed from the result's text and data, including their Base64 forms. A run that was given secrets keeps its Playwright trace archives, rewritten on the agent: every secret value is replaced with `***` in the trace's text (actions, network log, console, page snapshots, test source), and the parts that are not text (the screenshots in the filmstrip and any binary response bodies) are left out, so they show blank in the trace viewer. An archive that cannot be rewritten is deleted. Screenshots and videos of a failed run can still show what a test typed into a page, as for any secret.
- A value is fetched on every attempt and not cached, apart from the Vault login.
- Fetching adds the store's response time to the run, and the store must be reachable from the agent.
