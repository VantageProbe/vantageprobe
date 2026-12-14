# Changelog entries

A change that someone using VantageProbe would notice adds one small file here, instead of editing `CHANGELOG.md`. Two changes never conflict on the same lines that way, and the release folds the files into the changelog.

## The file

`changelog.d/<short-name>.<kind>.md`, where `<kind>` is one of `added`, `changed`, `deprecated`, `removed`, `fixed`, `security`:

```
changelog.d/check-grpc.added.md
changelog.d/agents-paging.changed.md
```

The content is one paragraph: what changed and, when it matters, what to do about it. Start with the part a reader scans for, in bold if it helps.

```
**gRPC health checks.** A `grpc` check calls the standard health service on a server and fails unless it reports the status you expect.
```

No list marker and no heading: the file name says which heading it goes under, and the release adds the marker.

## When one is needed

When a change touches the control plane (`src`, `migrations`, `public`), the agent, the CLI, the Terraform provider, the recorder, the Helm chart or the endpoint installers. Tests, documentation and the repository's own tooling do not need one. A pull request that changes nothing a user would notice can carry the `no-changelog` label instead.

`node deploy/changelog.mjs check` says what is missing, the way the pull request check does.

## At release

```sh
node deploy/changelog.mjs release 1.2.3
git add -A && git commit -m "Release 1.2.3"
git tag v1.2.3 && git push --follow-tags
```

The command moves every entry under its heading in `CHANGELOG.md`, turns what was unreleased into `## [1.2.3] - <date>` under a new empty `## [Unreleased]`, and deletes the files.
