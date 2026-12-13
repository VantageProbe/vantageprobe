# Versioning

VantageProbe has not had a stable release yet. This page says what a version number will promise once it does, and what is promised in the meantime.

## Convention

Versions follow [Semantic Versioning 2.0](https://semver.org/): `MAJOR.MINOR.PATCH`.

- `PATCH` increases for fixes that change no behaviour anyone could rely on.
- `MINOR` increases when something is added without breaking anything that exists.
- `MAJOR` increases when something that is covered below changes incompatibly.
- Before `1.0.0`, a `MINOR` release can contain a breaking change. [CHANGELOG.md](CHANGELOG.md) names each one under **Changed** or **Removed**, with what to do about it.

## What is covered

A breaking change to any of these needs a major version.

| Area | What counts as breaking |
|---|---|
| The team API under `/api/v1/` and its OpenAPI document | Removing or renaming a path, a field or a value; making an optional field required; changing a status code or the meaning of a field |
| The configuration in `docs/configuration.md` | Removing a variable, changing its default or its meaning |
| The command-line tools (the agent, the CLI and the endpoint agent) | Removing or renaming a flag; changing an exit code |
| The Terraform provider's resources and data sources | Removing or renaming an attribute; changing a default |
| The check types and the settings each one takes | Removing a type or a setting; changing what a setting means |
| What agents send to and read from the control plane | See [Agents and the control plane](#agents-and-the-control-plane) |
| Webhook payloads and the signature scheme | Removing or renaming a field; changing how a request is signed |
| The metric names the control plane exports | Removing or renaming a metric or a label |

Adding a field, a value, a setting, a check type or a metric is not a breaking change, so write consumers that ignore what they do not know.

## What is not covered

- **The web interface:** pages, their layout and their URLs change between any two releases. Use the API for anything a script depends on.
- **The database schema:** migrations are forward-only and run when the control plane starts. Read data through the API, not the tables.
- **Log lines and the wording of error messages.**
- **Behaviour that no page in `docs/` describes.**

## Agents and the control plane

An agent and a control plane are built to tolerate one being a release behind the other, so the control plane can be upgraded first and the agents afterwards. New abilities are announced in the control plane's heartbeat reply and an agent uses one only once the server says it understands it; result batching works this way. A change that needs both sides to move together is announced in the changelog one release before the release that requires it.

## Deprecation

Something that will be removed is first marked deprecated in the changelog for at least one `MINOR` release before it goes. Before `1.0.0` that is the only promise; from `1.0.0` a removal also waits for the next `MAJOR` release.

## Releases

A release is a tag of the form `vX.Y.Z`. Pushing one builds, signs and publishes the container images, the endpoint-agent binaries, the Terraform provider and the browser recorder, and attaches checksums and a software bill of materials. [Verifying a release](docs/operations.md#verifying-a-release) shows how to check each of them.

There is no fixed schedule. A release is cut when the default branch has enough for users to want, or a fix they need.

## Supported versions

Fixes go to the latest release and to the default branch. See [SECURITY.md](SECURITY.md) for how security fixes are handled.
