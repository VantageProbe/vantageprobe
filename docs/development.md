# Development

## Repository layout

| Path | What it is |
|---|---|
| `controlplane/` | TypeScript, Fastify and Postgres: web interface, scheduler, agent and team APIs, alerting. `src/` code, `migrations/` numbered SQL, `test/` tests |
| `agent/` | Go, standard library only: the agent and the endpoint agent |
| `tests/` | The Playwright project agents run, and the fixture that records timings and evidence |
| `cli/` | `vantageprobe.mjs`: checks as code and a CI gate (Node 18+, no dependencies) |
| `recorder/` | Chrome extension that records no-code steps; `core.js` and `watch.js` are also what the agent injects when a person records inside VantageProbe |
| `terraform-provider/` | Terraform provider (Go, terraform-plugin-framework) |
| `deploy/` | Backup script, HA and SSO examples, endpoint-agent installers and service files |
| `docs/` | This documentation |

## Running the tests

The control plane tests use a real Postgres (team isolation and row-level security cannot be meaningfully mocked):

```sh
cd controlplane && npm ci
TEST_DATABASE_URL=postgresql://user:pw@localhost:5432/vantageprobe_test npm test    # the role needs CREATEDB-level rights to build and drop a schema
```

`npm run test:shards` runs the same tests as three shards at once, each in a database of its own (`vantageprobe_test_shard1` to `_shard3`, made on first use, so the role needs CREATEDB), in about a third of the time; CI runs it this way. `node test/shards.mjs 4` picks another number of shards.

The repository's own scripts have tests that need nothing installed (`node --test "deploy/*.test.mjs"`). CI also checks that a change to the product adds a changelog entry (`node deploy/changelog.mjs check`), that no dependency of the control plane, the Playwright project or the documentation site is unused (`node deploy/unused-deps.mjs .` in each, after `npm ci`), and that every production dependency of the control plane is under an allowed licence (`node deploy/check-licenses.mjs controlplane`, after `npm ci`) and that `go.mod` and `go.sum` are tidy (`go mod tidy -diff`).

Formatting and lint checks run before the tests in CI: `npm run format:check` (Prettier, `npm run format` fixes it) and `npm run lint` (Biome), and `golangci-lint run` in `agent/` (config in `agent/.golangci.yml`).

The interface scripts (path ribbon, timeline, endpoint view, waterfall) and the pages themselves are tested in a real browser. The page test opens every page listed in the menu, and a detail page under each list, at desktop, tablet and phone width, and fails on sideways scrolling, text drawn over other text, a script error, a missing heading, a menu that does not mark the current section, or a detail page with no way back. They need Playwright and Chromium, are skipped where those are missing, and run in CI as "Browser tests":

```sh
cd controlplane && npm install --no-save playwright && npx playwright install chromium
TEST_DATABASE_URL=... npm run test:e2e
```

Among them, `test/e2e/visual.test.ts` draws a set of pages (sign-in, checks, the check and alert forms, browser defaults, secrets, roles, the test editor) in light and dark, at desktop and phone width, and compares them with the pictures kept in `controlplane/test/visual/chromium-<major>/`. Times, countdowns and charts are covered with a flat box first, and the same browser draws the same page to the pixel, so any change to the style sheet or a page's markup that shows is reported, with the new picture and one of what changed in `controlplane/test-results/visual/` (an artifact of the CI job when it fails). When the change is meant, keep the new pictures:

```sh
UPDATE_VISUAL=1 TEST_DATABASE_URL=... node --test dist/test/e2e/visual.test.js
```

Pictures are kept per Chromium major version, since browsers draw text a little differently from one version to the next; with a browser that has none, the comparison is skipped and says so.

Two scripts measure the system rather than check behaviour, both against a scratch database whose name contains `bench` or `scale`: `deploy/scale-bench.mjs` times the hot queries (CI runs it with `--assert`, so a query that starts reading history again fails the build) and `deploy/ingest-bench.mjs` measures results per second over HTTP, optionally with several control plane processes (`--replicas`), and agents that run many checks at a time (`--batch`): they ask for as many jobs and send the results together, compressed (`--one-by-one` has them ask for one job at a time, as older agents do). See [Scaling and sizing](scaling.md).

`deploy/scale-bench.mjs --save FILE` keeps what was measured and `--compare FILE` fails when a query has become much slower than in that file, after allowing for a machine that is slower overall. A release attaches its own `scale-bench.json`, and CI compares each change with the latest one.

```sh
cd agent && go vet ./... && go test ./...
cd terraform-provider && go vet ./... && go test ./...
cd tests && npm ci && npx tsc --noEmit -p .
node recorder/test/record.mjs     # needs Playwright and Chromium: loads the extension and records a real session
node recorder/test/playground.mjs # needs the network: records real clicks and typing on playwright-playground.com, replays them in a fresh browser (skips itself if unreachable)
node recorder/test/conformance.mjs # the conformance suite (below); CONFORMANCE_OFFLINE=1 runs only the cases that need no network
```

Some agent tests are opt-in because they need real services: `AGENT_TEST_BROWSER_DIR` (real Chrome), `SNMPD_TEST_ADDR` and `SNMPD_TEST_COMMUNITY` (a real `snmpd`), `DNSSEC_TEST_SERVER` and `DNSSEC_TEST_NAME` (a validating resolver).

## Releasing

A release is a version tag. Before cutting one, run the workflow without publishing anything: **Actions, Release, Run workflow**. A dry run runs the tests, builds both images for amd64 and arm64, every agent and Terraform provider binary, the macOS package and the software bill of materials, and uploads the files as a downloadable artifact; it pushes and signs no image and creates no release. The same dry run starts by itself every Monday, so a change that breaks the release shows up within days. Both the dry run and a real release begin by checking that the update signing key pair is whole and matching (`deploy/sign-update.sh`), before anything is built or pushed, and the tests a release runs are the very ones a merge runs (`ci.yml`, called from `release.yml`).

To release: move the Unreleased entries in `CHANGELOG.md` under a new version heading, commit, then tag and push the tag.

```sh
git tag -a v0.3.0 -m "v0.3.0" && git push origin v0.3.0
```

The workflow then publishes `ghcr.io/<owner>/vantageprobe-controlplane` and `vantageprobe-agent` (tagged `0.3.0`, `0.3`, `latest`, signed, with a bill of materials and provenance), the agent archives for Linux, macOS and Windows, the macOS package, the installers, the Terraform provider, the browser recorder, `SHA256SUMS` (signed) and a GitHub release with generated notes. How to verify it is in [Operations](operations.md#verifying-a-release).

Things to know before the first one:

- **The installers and the endpoint agent's self-update download from the release page** (`releases/latest/download`, or `RELEASE_BASE` if you mirror it). While the repository is private, those downloads need a token, so a laptop cannot install from it; the control plane's own images are the same until the package is made public. Publish the first release when the repository is public, or point `RELEASE_BASE` at a mirror.
- **Keyless signing writes to a public log.** The signatures are recorded in the public Sigstore transparency log, which includes the repository name, the workflow path and the commit. For a private repository that makes those names public. Do the first signed release after the repository is public, or accept that.
- **A published tag is hard to take back.** Images and files may be pulled within minutes. To withdraw one, delete the release and tag, delete the image versions under the repository's Packages, and release a fixed version.

## The documentation site

`deploy/docs-site` turns `docs/` and the README into a static site with a sidebar, search and light and dark themes, and checks that every link, section anchor and image resolves (CI runs it on every push, so a renamed heading or a moved file fails the build). On `main` the Documentation site workflow publishes it to GitHub Pages; the one-time setup is Settings, Pages, Source: GitHub Actions.

```sh
cd deploy/docs-site && npm install && node build.mjs --out ../../site --check
python3 -m http.server -d ../../site 8000     # then open http://localhost:8000
```

## Screenshots

The images in `docs/img` come from a control plane loaded with the demo data. `deploy/docs-screenshots.mjs` retakes them (see its header for the steps), so they can be refreshed whenever the interface changes.

## Conventions

- A new route must scope every query to the active team, and a new table with an `org_id` column needs a `team_isolation` row-level-security policy: a test fails otherwise.
- Schema changes are new numbered files in `controlplane/migrations/`; never edit one that has shipped.
- The agent depends only on the Go standard library and `golang.org/x/crypto` (for SSH). Do not add other dependencies without discussing it first.
- Every page is checked with axe-core (WCAG 2 A/AA) in both themes.
- Changes ship with tests that exercise the real behaviour, not only the happy path.

See [CONTRIBUTING.md](../CONTRIBUTING.md).

## The recorder conformance suite

`recorder/test/conformance.mjs` takes each case through the whole life of a step, because something that works in the editor can still fail once it has been
saved and deployed:

1. **Record** the way a person does: real mouse and keyboard events through the recorder's own page scripts and glue, or through the real recording session
   (`cases/session.mjs`: mouse and keyboard in the picture, then Finish, which is how checks inside iframes, popups and the final-flush guarantee are tested),
   or write the steps by hand as the editor does (waits, variables, groups, retries, optional steps).
2. **Inspect** what was generated: every target is a kind the runner reads, none repeats, and no long structural path sits beside a semantic target.
3. **◎ Show target**, **▶ Run this step**, **▶▶ Run from here** in a real recording session (`agent/record.mjs`, spoken to the way the agent speaks to it): each target
   finds exactly one visible element, the first target is the one used, and a run from a clean browser works.
4. **Save and deploy** through the control plane's own code: `validateSteps`, `generateSpec`, a commit in the tests repository, the tarball an agent downloads.
5. **Execute on the agent**: the agent's own browser runner (`agent/conformance_test.go`) runs every deployed spec.
6. **Read the evidence** the agent reports: the target that found each element matches what ▶ used, groups and timings are reported, a failing run leaves a
   screenshot or trace, a secret reaches the page and is not in the saved steps.

Cases live in `recorder/test/conformance/cases/`: `playground`-style ones need the network (playwright-playground.com) and are skipped without it; the rest run
against pages in `conformance/fixtures/`. **Every recorder or runtime bug a case (or a person) finds is reduced to the smallest page that shows it and added to
`cases/regressions.mjs`**, which runs offline in CI, so a fix for one site hardens the recorder for every site. Say in a comment where the bug was found.
`CONFORMANCE_ONLY=<text>` runs the cases whose id or area contains it, and `CONFORMANCE_VERBOSE=1` prints the steps each case recorded.

## The agent result contract

What an agent sends for a finished run is described in `controlplane/result.schema.json`. The agent's `Result` struct (`agent/main.go`) and the control plane's ingest follow it. `TestResultMatchesSchema` in the agent fails when a field is added, renamed or retyped on one side only, and `controlplane/test/contract.test.ts` checks the control plane side. At run time every result is checked against the schema in observe mode: a mismatch is counted in `vantageprobe_result_contract_violations_total` and logged once, but the result is still handled. Unknown fields are allowed so an older control plane accepts a newer agent. Change the schema first, then both sides. What follows a result later (the `Addition` struct, `definitions.addition` in the schema) is held to the same rule.

## Replaying a detector on history

Before a new way of deciding "this is unusual" is allowed to alert anyone, run it over history. `controlplane/src/replay.ts` runs a detector over a series of runs as if it were live and scores it against the stretches that were really bad: how many incidents it caught, how long after they began, and how many alerts nobody needed. It comes with a seeded generator for scenarios (daily swing, noise, spikes, slowdowns, outages) and three detectors to compare: a fixed limit, the product's usual-range rule (median plus four robust deviations, three runs in a row), and a changepoint detector (a one-sided CUSUM on log latency, with a reference for each hour of the day).

On the generated scenarios the changepoint detector found sustained 20 to 40 percent slowdowns that the other two missed or found much later, with no false alerts; the usual-range rule reacts faster when a slowdown is large. Those numbers are from generated data, so they show the detectors behave as designed, not how they will do on your services.

To try it on your own history: `cd controlplane && npx tsc -p . && cd .. && node deploy/replay.mjs --db <postgres url> --days 30` prints, for each busy check and agent, how many alerts each detector would have raised. The changepoint detector is not wired into alert rules yet.
