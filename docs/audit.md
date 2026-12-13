# Audit log

The audit log answers who did what to which thing, what changed field by field, from where, and whether it was allowed. Open it under **Settings → Audit log** (roles with the *audit log* permission, by default only Admin; site administrators can include every team).

<p align="center"><img src="img/audit.png" alt="The audit log: who changed what, field by field, with the outcome" width="720"></p>

## What is recorded

Every change made in the interface or with an API token (the REST API, Terraform, the CLI, CI) is one event:

| Field | Meaning |
|---|---|
| When | To the millisecond, shown in your time zone and as UTC |
| Who, and what kind | A person (`user`), an API token (`token:name`), single sign-on (`sso`), SCIM provisioning (`scim`) or the system |
| Action | For example `check.update`, `alert_rule.delete`, `member.set_role` |
| Thing | The kind, name and id of what was changed. The name is kept after the thing is deleted |
| Outcome | `success`, `denied` (the account's role did not allow it; nothing changed) or `failed` (a failed sign-in) |
| Changes | The fields that changed, each with its value before and after, such as `interval_seconds: 60 → 30` or `config.expect_status: 200 → 204`. A created thing lists everything it was created with; a deleted one lists everything that was removed |
| Request | Address, browser, method, path, response status and request id |
| Integrity | A hash that ties the event to the one before it |

Edits that do not change anything record no field changes. Forms refused for what was typed (a missing name, a weak password) are not recorded; attempts the role does not allow are.

### What is never recorded

Passwords, tokens, API keys, secret values, signing secrets, TOTP secrets, cookies and authorization headers. A **secret** or **variable** shows its name and whether its value changed (a short fingerprint changes), never the value. A webhook shows its host, not its address (the path is often a credential). Credentials inside URLs (`https://user:pass@host`) are masked, and any field whose name looks like a credential is replaced with `[redacted]`.

## Finding events

Filter by period (or from and to), who, kind of actor, action, kind of thing, outcome, and any word: a name, a field (`interval_seconds` finds every edit that changed it) or a value. **History of this thing** on an event lists every event for the same check, rule or member. Click an event for the full picture: the before and after of each field, the request, and the raw event.

## Proving it was not tampered with

Each event stores the hash of the event before it, and its own hash covers all its content. **Verify integrity** recomputes the chain and reports the first event that was changed after it was written, or the first place an event was removed. Verification starts at the oldest event kept, so removing old events by retention is fine.

The chain alone does not stop someone with write access to the database: they can change an event and recompute every hash after it, and the chain holds together again. What they cannot change is a copy already outside VantageProbe. So keep the **head of the chain** (an event number and its hash, shown after verifying) somewhere else, or better, let VantageProbe send it for you with the audit stream below. Later, **Check an anchor kept outside VantageProbe** on the audit page (or `GET /api/v1/org/audit/verify?id=<event>&hash=<hash>`) proves that the event still has that hash and that every event after it follows from it unchanged. If anything up to the anchor was changed or removed, it says where.

### Streaming to a receiver outside VantageProbe

Set `AUDIT_STREAM_URL` and every event is pushed, as it is written, to a receiver you control, along with an **anchor** (the verified head of the chain) every `AUDIT_ANCHOR_MINUTES` (60 by default):

| `AUDIT_STREAM_URL` | What is sent |
|---|---|
| `https://siem.example/vantageprobe` | `POST` of JSON `{"source":"vantageprobe","events":[…],"anchor":{…}}`, the events in the same shape as the API. With `AUDIT_STREAM_SECRET` set, each request carries `X-VantageProbe-Signature: t=<unix seconds>,v1=<hex>`, where the hex is HMAC-SHA256 of `<t>.<body>` with the secret: check it, and refuse a `t` more than a few minutes old. |
| `syslog+tls://siem.example:6514` | RFC 5424 syslog over TLS with octet counting (RFC 6587), facility *log audit*, one message per event with the event as a CEF line. The anchor is a CEF event `audit.anchor` with the event number in `externalId` and the hash in `cs5`. For a private CA, give the server `NODE_EXTRA_CA_CERTS`. |
| `syslog://relay:514` | The same over plain TCP, for a relay on the same network. |

How it behaves:

- **Nothing is lost while the receiver is down.** Where the receiver is up to is kept in the database; VantageProbe retries with a growing wait (up to five minutes) and then sends everything it missed, in order. An event can be sent twice after a crash at the wrong moment, never skipped: deduplicate on the event `id`. With `AUDIT_RETENTION_DAYS` set, events the receiver does not have yet are not deleted.
- **A new receiver gets the whole log**, from the oldest event kept, so it can check the chain from the start itself.
- **Before each anchor, every event since the last one is verified.** If the chain does not hold together, no anchor is sent; the receiver gets `chain_broken` (JSON) or a severity-10 CEF event `audit.chain_broken` instead, at every anchor until someone looks.
- With several replicas, only the leader sends.
- **Verify integrity** shows superadmins where the stream stands: up to date or how many events are waiting, the last error, and the last anchor.

## Getting it out

- **CSV**, **JSON** (one event per line) and **CEF** (Common Event Format, one line per event, which Splunk, QRadar, Microsoft Sentinel, Elastic and most other SIEMs read) downloads, respecting the filters on the page.
- **API for a log shipper or SIEM:** `GET /api/v1/org/audit?after=<last id>&limit=500` with an admin token returns events oldest first with a `next` cursor, so a shipper can poll. Add `&format=cef` for one CEF line per event instead of JSON (the cursor to continue from is then in the `X-Next-Cursor` response header). `GET /api/v1/org/audit/verify` runs the integrity check. In CEF, the severity is 3 for a success, 6 for a denied attempt and 7 for a failed sign-in.

## Retention

Events are kept forever unless `AUDIT_RETENTION_DAYS` is set, in which case older events are deleted by the hourly maintenance job.
