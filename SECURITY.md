# Security policy

## Reporting a vulnerability

Please report security problems **privately**, not in a public issue: on GitHub, open the **Security** tab of this repository and choose **Report a vulnerability**. Include what you found, how to reproduce it, and the version.

You can expect an acknowledgement within 3 working days and, after triage, a severity and a fix timeline within 10 working days. Fixes for critical issues are released as soon as they are ready, with an advisory. We will credit you in the release notes unless you prefer otherwise. Please give us a reasonable time to ship a fix before disclosing publicly.

## Supported versions

VantageProbe has not had a stable release yet. Fixes go to the latest release and the default branch. Once there is a `1.0`, the latest minor release and the one before it get security fixes.

## Safe harbour

Research that stays within this policy (your own installation, no access to other people's data, no disruption of services you do not own, private reporting) is welcome, and we will not take action against you for it.

For how the system handles data and credentials, see [docs/security.md](docs/security.md).

## What is in scope

The control plane, the agent and endpoint agent, the installers, the Terraform provider and the browser recorder. Particularly interesting: anything that crosses a team boundary, bypasses sign-in or two-factor, exposes a secret, makes the server request an address it should not, or lets one agent act as another.

## Design notes that help you assess a finding

- Agents and endpoint agents only call out; nothing connects in to them.
- Team separation is enforced in queries and again by Postgres row-level security; a test fails if a table with an `org_id` has no policy.
- Secrets are encrypted with AES-256-GCM, shown once, kept out of the audit log and removed from submitted results. API, SCIM, agent, enrollment and snapshot tokens are stored only as hashes.
- Public pages (status pages, snapshots, subscription forms) send a strict content security policy and expose no targets, agent names or ids unless a team chooses to share them.
- Every response carries `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, a same-origin referrer policy and a restrictive permissions policy. Evidence files an agent uploads that a browser could run (saved pages, SVG) are served under a `sandbox` content security policy, so they cannot act as the signed-in person.
- Alert destinations that are link-local addresses (where cloud instances keep their credentials) are always refused; `WEBHOOK_BLOCK_PRIVATE=true` also refuses private networks.
- Check targets and spec names are never passed to a tool as something it could read as an option: values starting with `-`, or containing spaces or control characters, are refused when a check is saved and again by the agent.
- Team isolation and viewer access are tested against every route the server registers, using the real ids of another team's records.
- Release archives are published with `SHA256SUMS`, and the endpoint installers refuse to install when the checksum does not match.

## Known limits

- The Playwright report that a browser check produces is a page of its own that loads its data from its own folder, so it cannot run under a sandbox and is served from the control plane's origin. It comes from the agent's own test run. An agent that is compromised could therefore write a report that runs in the browser of someone who opens it. Treat an agent token as able to affect what the people who read its results see, give agents their own tokens, and rotate a token when a machine is lost.
- Alert webhooks to machines on the same network are allowed by default, because that is the usual setup; people who may edit alerts can point a channel at any private address unless `WEBHOOK_BLOCK_PRIVATE` is on.

## Hardening checklist for operators

Run behind HTTPS; set `CONTROLPLANE_BIND=127.0.0.1` when a reverse proxy is the only way in; set a strong `ADMIN_PASSWORD` and a `SECRETS_KEY`; turn on two-factor sign-in or SSO; use per-team API tokens with the `viewer` role where write access is not needed; keep `PUBLIC_URL` correct; back up with `deploy/backup.sh`.
