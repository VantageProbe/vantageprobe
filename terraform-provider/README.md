# Terraform provider for VantageProbe

Manage a VantageProbe team as code: checks, variables, environments and endpoint tests. It talks to the control plane's team API, so it needs a **team API token with the admin role** (Settings → API tokens) and works on that team only.

```hcl
terraform {
  required_providers { vantageprobe = { source = "vantageprobe/vantageprobe" } }
}

provider "vantageprobe" {
  url   = "https://vantageprobe.example.com"   # or VANTAGEPROBE_URL
  token = var.vantageprobe_token               # or VANTAGEPROBE_TOKEN
}

resource "vantageprobe_environment" "staging" { name = "staging" }

resource "vantageprobe_variable" "base" {
  name  = "baseUrl"
  value = "https://shop.example.com"
}
resource "vantageprobe_variable" "base_staging" {
  name        = "baseUrl"
  value       = "https://staging.shop.example.com"
  environment = vantageprobe_environment.staging.name
}

resource "vantageprobe_check" "home" {
  name             = "Shop home"
  type             = "http"
  target           = "{{var.baseUrl}}/"
  interval_seconds = 60
  tags             = ["shop"]
  config_json      = jsonencode({ expected_status = 200, assertions = ["body contains Acme"] })
}

resource "vantageprobe_endpoint_test" "intranet" {
  name   = "Intranet reachable"
  type   = "http"
  target = "https://intranet.example.com"
}
```

| Resource | Notes |
| --- | --- |
| `vantageprobe_check` | All check types. `config_json` takes the same keys as the API's `config` object. Import by check id. |
| `vantageprobe_variable` | Default value, or an override for one environment. Import as `<environment>/<name>` or `/<name>`. |
| `vantageprobe_environment` | Import by name. |
| `vantageprobe_endpoint_test` | Run by every enrolled device. The server has no edit call, so any change replaces it. |
| `vantageprobe_alert_channel` | Slack, Teams, webhook, email, PagerDuty or Opsgenie. The webhook URL or key is a credential and is never read back, so changes made outside Terraform are not detected for it. |
| `vantageprobe_alert_rule` | All rule kinds, with references to checks and channels by slug and name. |
| `vantageprobe_slo` | Objectives with error budgets. The server has no edit call, so changes replace it. |
| `vantageprobe_status_page` | A public page with its components, in order. |
| `vantageprobe_maintenance_window` | Planned windows; changes replace it. |
| `vantageprobe_workflow` | What happens when an alert opens or recovers. `graph` is the canvas JSON (or `jsonencode(...)`); a graph written in another order is not reported as a change. Secrets are referenced as `{{secret.NAME}}` and never stored in it. |
| `vantageprobe_change` | Records a deploy, config change or incident (use it with a trigger so it is recorded on each rollout). |
| `vantageprobe_secret` | A team secret. The value cannot be read back, so Terraform keeps it in state: protect the state. |
| `vantageprobe_external_secret` | A secret kept in a vault, a cloud secret store or a file on the agent. Only the provider and reference are stored, so no secret value is in state (see `docs/secrets.md`). |
| `data.vantageprobe_checks` | List the team's checks, optionally by `tag`. |

Drift: a check, variable, environment or endpoint test deleted in the UI is planned for re-creation; edits to a check's name, target, interval, timeout, enabled flag, group, tags or environment are reported and reverted. `config_json` is write-only (not read back), so UI edits to type-specific settings are not detected.

## Build and use locally

```sh
go build -o terraform-provider-vantageprobe .
```

Point Terraform at the binary with a development override in `~/.terraformrc`:

```hcl
provider_installation {
  dev_overrides { "vantageprobe/vantageprobe" = "/path/to/terraform-provider" }
  direct {}
}
```

Release builds are attached to each GitHub release for every platform.
