# Contributing to VantageProbe

Thanks for helping. Bug reports, documentation fixes, new check types and pull requests are all welcome.

## Before you start

- **Bugs and ideas:** open an issue using the template. For a bug, include the version (`vantageprobe-agent --version`, or the image tag), what you did, what you expected and what happened.
- **Larger changes:** open an issue first so we can agree on the approach before you spend time on it.
- **Security problems:** do not open a public issue. See [SECURITY.md](SECURITY.md).

## Setting up

You need Node 22, Go 1.25 and a Postgres you can create schemas in. [docs/development.md](docs/development.md) has the repository layout and how to run every test suite. The short version:

```sh
cd controlplane && npm ci && TEST_DATABASE_URL=postgresql://user:pw@localhost:5432/vantageprobe_test npm test
cd agent && go vet ./... && go test ./...
```

## What a good pull request has

- **A focused change** with a clear description of the problem it solves.
- **Tests that exercise the real behaviour.** The control plane tests run against a real Postgres on purpose; please do not mock the database. A bug fix starts with a test that fails without the fix.
- **Team scoping.** Every new route filters by the active team, and every new table with an `org_id` column needs a `team_isolation` row-level-security policy (a test fails if it is missing).
- **A migration, not an edit.** Schema changes are new numbered files in `controlplane/migrations/`.
- **No new agent dependencies.** The agent uses the Go standard library and `golang.org/x/crypto`; talk to us first if you need more.
- **Accessible interface changes.** New pages pass axe-core (WCAG 2 A/AA) in light and dark themes and work from the keyboard.
- **Documentation** in `docs/` for anything a user would otherwise have to discover by accident, and a changelog entry: a small file in `changelog.d/` ([how](changelog.d/README.md)), not an edit to `CHANGELOG.md`.
- Code that passes the checks CI runs: `gofmt`, `go vet` and `golangci-lint` for Go; `npm run format:check`, `npm run lint` and `npx tsc` for TypeScript. `npm run format` fixes formatting for you.

## Code style

The formatters settle layout; these are the habits they cannot enforce.

- **Short lines, one thing per line.** Lines stay under about 100 columns and a line does one thing, so a diff reads like the change. Page markup lives in `html` templates that Prettier formats like HTML; when a template grows past a screen, move a part of it into a function with a name.
- **Early returns.** Handle the failure and return, so the main path is not indented under conditions. In Go the success path runs down the left edge.
- **Name what a function does, and comment why.** A comment explains a reason, a limit or a surprise that the code cannot show; it does not repeat the code. Exported Go identifiers and TypeScript functions used across files get a doc comment that starts with the name.
- **Errors say what failed and what to do.** Wrap with context (`fmt.Errorf("read spool: %w", err)`); a message shown to a person names the setting or the action that fixes it.
- **No dead code.** Unused imports, parameters, variables and functions are removed, not left for later. The linters fail the build on them.
- **Tests read as sentences.** A test name says the behaviour (`keeps another team out of the key and the peers`), one behaviour per test, against the real database rather than a mock.

## Versions and compatibility

[VERSIONING.md](VERSIONING.md) lists what is covered by a version number. A change to any of it needs a changelog entry under **Changed** or **Removed** that says what to do about it.

## Commit messages

A short imperative summary line (“Add SNMP check type”), then a paragraph on why when it is not obvious.

## License

By contributing you agree that your contribution is licensed under the [Apache License 2.0](LICENSE).
