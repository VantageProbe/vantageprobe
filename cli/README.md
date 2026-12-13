# VantageProbe CLI

Checks as code and a CI gate. One file, no dependencies, Node 18+.

```sh
export VANTAGEPROBE_URL=https://vantageprobe.example.com
export VANTAGEPROBE_TOKEN=cs_…            # an admin API token (Settings, API tokens)

node cli/vantageprobe.mjs export -f vantageprobe.json      # start from what exists
node cli/vantageprobe.mjs diff   -f vantageprobe.json      # + create  ~ update  - delete (with --prune); --exit-code fails on drift
node cli/vantageprobe.mjs apply  -f vantageprobe.json --prune
node cli/vantageprobe.mjs run --tag smoke              # run now, wait, exit 1 if any agent failed
node cli/vantageprobe.mjs deploy-tests ./tests         # upload Playwright files and deploy
```

The file is JSON:

```json
{
  "environments": ["staging"],
  "variables": { "baseUrl": { "default": "https://www.example.com", "staging": "https://stg.example.com" } },
  "checks": [
    { "name": "Home", "slug": "home", "type": "http", "target": "{{var.baseUrl}}/", "interval_seconds": 60,
      "tags": ["smoke"], "group": "Web", "environment": "staging",
      "config": { "assertions": ["status = 200", "time < 800"] } }
  ]
}
```

Checks are matched by `slug`. Only fields present in the file are managed; fields it leaves out are not reported as drift.
Nothing is deleted unless you pass `--prune`. `run` exits 0 when every agent passed, 1 when any failed or reported nothing before `--timeout`.
Secrets are never in the file: reference them as `{{secret.NAME}}` and create them in Settings. Terraform users can drive the same
`/api/v1/org` API (see `/api/v1/openapi.json`).

## Recording changes from CI

```sh
node cli/vantageprobe.mjs change --title "deploy checkout v1.4.2" --tag checkout --link https://github.com/acme/shop/releases/tag/v1.4.2
```

`--kind` is `deploy` (default), `config`, `incident` or `other`; limit what it affects with one of `--tag`, `--group` or `--check <slug>` (none = every check); `--at` backdates it. Charts mark it, alerts that fire soon after mention it, and the Changes page shows what happened to each check afterwards.

### Release gates

```sh
node cli/vantageprobe.mjs change --title "deploy checkout v1.4.2" --tag checkout --gate
node cli/vantageprobe.mjs gate <change-id> [--before 60] [--after 30] [--min-runs 5] [--timeout seconds]
```

`--gate` (or `gate` for a change recorded earlier) waits until the runs after the change have been compared with the runs before it, polling every 30 seconds, and prints each check that got worse and why. It exits 0 when no check got worse, 1 when one did (as soon as it is clear, without waiting for the end of the window), and 3 when there were too few runs or the timeout ran out. By default it waits for the window after the change plus ten minutes. `--json` prints the whole verdict. See `docs/integrations.md` for how the verdict is reached.

