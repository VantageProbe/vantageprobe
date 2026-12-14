# Authentication and access

Sign-in options, from simplest to most integrated. They work together: keep the built-in administrator as a break-glass account when you turn on SSO.

- **Local accounts** with passwords, invites by email and password reset (needs `SMTP_URL`).
- **Two-factor sign-in** (TOTP) per account.
- **OpenID Connect**, built in.
- **SCIM 2.0** provisioning from your identity provider.
- **Header SSO** behind an authenticating reverse proxy (oauth2-proxy, Authelia, Cloudflare Access).

## Two-factor sign-in

Under Settings, *Two-factor sign-in*, set up any authenticator app (TOTP) by entering the key or opening the `otpauth://` link, confirm a code, and save the eight single-use recovery codes. After that the password is followed by a code (a code works once; five wrong ones end the attempt). A password alone stops working over HTTP Basic for that account, so scripts should use API tokens. The key is stored encrypted with `SECRETS_KEY`, which must be set. A site administrator can reset someone's 2FA from the people table. Accounts behind SSO use the identity provider's own second factor.

## OpenID Connect

No proxy needed: set `OIDC_ISSUER` (any compliant provider: Okta, Entra ID, Google, Keycloak, Authentik...), `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`, and register `<PUBLIC_URL>/login/oidc/callback` as the redirect URI. The sign-in page then shows an SSO button. It uses the authorization-code flow with PKCE, state and nonce, and checks the ID token's RS256/ES256 signature (keys fetched from the provider, re-fetched when they rotate), issuer, audience, expiry and nonce. Groups in the `OIDC_GROUPS_CLAIM` claim (default `groups`) become roles: `OIDC_ADMIN_GROUP` members are site administrators; with `OIDC_TEAM_GROUP_PREFIX` set, `<prefix><team-slug>:<role>` (admin, viewer or one of the team’s own roles) gives that role in that team; `OIDC_DEFAULT_TEAM` and `OIDC_DEFAULT_ROLE` give everyone a role in one team. Roles are re-synced at every sign-in, only for what the provider granted (roles an admin set manually are left alone). Optional: `OIDC_ALLOWED_DOMAINS`, `OIDC_AUTO_CREATE=false` (only people who already have an account), `OIDC_BUTTON` (button text). An existing account is linked by *verified* email only. Local password sign-in keeps working next to it, so keep the built-in admin as a break-glass account.

### Provider notes

- **Keycloak:** add a *Group Membership* mapper to the client with the claim name `groups` and **Full group path** off, so groups arrive as `vantageprobe-team:main:admin` rather than `/vantageprobe-team:main:admin`.
- **Okta:** add a *Groups claim* to the authorization server (name `groups`, a filter such as *Starts with* `vantageprobe-team:`), and request the `groups` scope with `OIDC_SCOPES="openid profile email groups"`.
- **Microsoft Entra ID:** use the tenant-specific issuer (`https://login.microsoftonline.com/<tenant-id>/v2.0`). Under *Token configuration*, add a groups claim and choose **Groups assigned to the application**; with the default group IDs the claim holds object GUIDs, so name your VantageProbe groups by GUID (`<prefix><team-slug>:admin` becomes the group's object ID) or emit the cloud-only group display names. A person in too many groups gets no groups claim at all; VantageProbe says so on the sign-in page rather than guessing.
- **Providers that keep groups out of the ID token** (some return them only from the userinfo endpoint) work: VantageProbe asks userinfo when the token has no groups claim.

## SCIM 2.0 provisioning

Site administrators open **SCIM** (`/scim`) to create a bearer token (shown once, stored hashed), then point Okta, Entra ID, OneLogin or Keycloak at `<PUBLIC_URL>/scim/v2`. Users are created, updated, deactivated (sessions end at once) and deleted; groups named `<team-slug>:<role>` (admin, viewer or one of the team’s own roles) hold a team's members. Supports filters on `userName`, `externalId`, `emails.value` and `displayName`, PATCH in the Okta and Entra styles, and discovery endpoints. Site administrators are never exposed to or changed by SCIM.

## Header SSO behind a proxy

Set `AUTH_MODE=header` and `AUTH_PROXY_SECRET` (`openssl rand -hex 32`). Put an authenticating proxy (oauth2-proxy, Authelia, Cloudflare Access) in front that sends the user and groups headers plus `X-Proxy-Secret`; see `deploy/sso-nginx.conf`. The control plane refuses to start without the secret and ignores user headers on requests that lack it. Keep port 8080 off the network (`CONTROLPLANE_BIND=127.0.0.1`). `AUTH_ADMIN_GROUP` members are site administrators and `AUTH_VIEWER_GROUP` members are viewers in every team. With `AUTH_TEAM_GROUP_PREFIX` set, a group such as `vantageprobe:net-ops:admin` gives admin in that team only (and can raise a site-wide viewer for one team); people with no matching group are refused.


## Roles and permissions

What a person can see and change is decided by their **role**, chosen per team under *Settings*, *Roles*. Every team has two built-in roles that cannot be edited or deleted:

- **Admin**: everything, including people, roles, API tokens and secrets.
- **Viewer**: sees checks, results, alerts, agents and configuration, and changes nothing. A viewer does not see the audit log, the people list, API tokens or secret names.

Create as many roles of your own as you need. A role is a matrix of permissions per area: checks and results (see, run now, create and edit, delete), alerts (see, acknowledge and mute, create and edit), agents, endpoints, browser tests, variables, secrets, maintenance windows, SLOs, status pages, shared snapshots, changes, the audit log, people, roles and API tokens. Changing something implies seeing it, so ticking *Change* also ticks *See*. The role form offers starting points (Operator, Check author, Auditor) that are copied, not linked.

<p align="center"><img src="img/role-editor.png" alt="Creating a role: a permission grid per area" width="720"></p>

- The menu, buttons and pages follow the role, and the server refuses anything the role does not include (the refusal names the missing permission and is recorded in the audit log as `denied`).
- **No escalation:** you can only give a role permissions you hold yourself, only assign roles you could create, and cannot change or remove someone who holds more than you. Only an Admin can create another Admin.
- **Deleting a role** asks which role its people get instead. A role cannot be deleted while someone still holds it.
- Changes to roles, and every change of someone's role, are in the audit log with the permissions added and removed.
- Roles are per team, so the same person can be an Operator in one team and a Viewer in another. API tokens keep the two levels `admin` and `viewer`. SSO and SCIM groups can name any of the team's roles (`<team-slug>:<role>`); a group naming a role the team does not have grants nothing.
- A member limited to some groups of checks (see *Groups* in Settings) keeps seeing only those, whatever their role.

## Team isolation

Queries filter by team, and a second layer sits under them: while serving a signed-in request the app runs as the Postgres role `vantageprobe_app` with `app.org_id` set, and row-level security hides every other team's rows whatever the SQL says. The scheduler, migrations, sign-in and public status pages run unscoped. If the database role cannot create roles, migration 011 warns and the app falls back to the query filters (`/healthz` shows `"rls": true` when active). A test fails if a table with an `org_id` column ships without a policy.

## API tokens

Create a token in Settings (shown once; only a fingerprint is kept) and send `Authorization: Bearer cs_…` to `/api/v1/org`. Tokens belong to one team and carry the `admin` or `viewer` role; viewer tokens are read-only. See [Automation](automation.md#api).
