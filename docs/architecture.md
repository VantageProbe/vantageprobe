# Architecture

VantageProbe is two programs and a database. **Agents** run the checks, close to what is being measured. The **control plane** decides what runs
where and when, keeps the results, raises alerts and serves the interface. **Postgres** holds everything that must survive a restart.
Agents only ever make outbound HTTPS requests, so they can sit behind NAT or a firewall and nothing needs to be opened inward.

## The whole system

```mermaid
flowchart LR
  subgraph sites["Your sites (any number)"]
    A1["Agent<br/>Go · Chrome · path prober"]
    A2["Agent"]
    E1["Endpoint agent<br/>on a laptop"]
  end
  subgraph cp["Control plane (1..n replicas) · TypeScript · Fastify"]
    API["Agent API<br/>lease · results · evidence"]
    UI["Web UI + team API<br/>server-rendered"]
    SCH["Leader only<br/>scheduler · rollups · retention"]
    AL["Alert engine<br/>templates · quorum"]
    W["Job wake-ups + agent channel<br/>LISTEN / NOTIFY"]
  end
  PG[("PostgreSQL<br/>row-level security")]
  OBJ[("Evidence<br/>disk or S3-compatible")]
  OUT["Slack · Teams · PagerDuty<br/>email · SMS · webhooks"]
  OTEL["OpenTelemetry<br/>(optional)"]
  A1 -- "HTTPS + one WebSocket, outbound only" --> API
  A2 --> API
  E1 --> API
  API --> PG
  UI --> PG
  SCH --> PG
  PG -- "NOTIFY: job queued" --> W
  W --> API
  API --> OBJ
  UI --> OBJ
  API --> AL
  AL --> OUT
  API --> OTEL
```

## Life of one run

```mermaid
sequenceDiagram
  autonumber
  participant S as Scheduler (leader)
  participant DB as Postgres
  participant G as Agent
  participant C as Control plane
  S->>DB: due pairs (index range on next_due) -> INSERT jobs
  DB-->>C: NOTIFY vantageprobe_jobs (agent ids)
  G->>C: POST /jobs/next, room for 18 checks and 2 tests by hand (already waiting)
  C->>DB: one statement takes the jobs of every agent that is asking (FOR UPDATE SKIP LOCKED)
  C-->>G: up to 18 checks, with secrets filled in just now
  G->>G: run them (HTTP, DNS, browser, traceroute, ...)
  G->>C: POST results (+ evidence tarball on failure)
  C->>DB: one transaction for the results that arrived meanwhile: jobs done, runs, steps, hops, requests
  Note over DB: triggers keep pair_last (next due) and run_latest (newest result) current
  C-->>G: accepted
  C->>DB: judge the alert rules for the whole round; what starts or ends is saved with a note that people are to be told
  C->>C: send the messages, in the background
```

Jobs are handed out in rounds (`leasing.ts`). An agent says how many jobs it could start right now in each of three lanes: scheduled checks, browser tests, and checks a person started with Run now. It keeps two questions open, one for browser tests and one for the rest, so that neither waits for the other. What the agents of a team ask while a round is going is answered by the next one: one statement takes the jobs for all of them, and each check is read and filled in once, however many agents run it. Both happen in one transaction, so when something goes wrong no job was taken.

An answer can get lost on the way: a connection breaks, or a proxy gives up on a request that was waiting. The agent then asks again and names the jobs it does have. (Its questions are `POST` requests for the same reason: HTTP clients and proxies send a `GET` once more by themselves when a connection breaks, and nobody would learn that the first one had been handed jobs. Agents from before still ask with a `GET` and get one job at a time.) Any others it was handed wait for it again, and an older question of that agent that still waits on some replica is dropped, or the next job would go the same way. An agent that stops gives its jobs back, and one that starts says first that it holds none. What is left after all that is freed when its lease runs out, a minute after the check's own timeout.

Results are stored in rounds (`resultstore.ts`, `coalesce.ts`). A result that arrives while nothing is being written is stored at once; what a team's agents send while a transaction is going waits for the next one and is written together, with one statement per table however many there are. An agent gets its answer after the commit. When the database refuses something in a round, the round is halved until the run it is about is alone; that run is stored without its details, or refused, and the others are not affected. When it is the database itself that fails, nothing is stored, every agent is told to try again, and each keeps its results until then.

### The network path follows

Tracing a path takes seconds, and longer when packets are lost, which is when somebody waits for an alert. So a result does not wait for its path. The agent measures beside the check, keeps what it measured for the runs that follow, and refreshes it before it is too old. When a path is still being measured as the run ends, the result goes out at once and says so (`path_pending`), the slot is free for the next check, and the path follows as an addition to the run (`runadditions.ts`). The run's page says that the path is on its way and shows it when it arrives; alerts on loss or jitter are judged then, the others when the result came in. A path that has not arrived three minutes after the run (the agent was stopped, say) is shown as missing.

Additions wait in the agent's spool like results do, go out after the result they belong to, and travel in requests of their own, one at a time, so that no result waits for them. An agent sends them only to a control plane that offers `additions` in its heartbeat; with an older one, the result waits for its path as it used to, but the slot is free.

### Alerts

An alert passes through three steps, each of which can stop half way and be picked up by any replica:

1. **Judge** (`alertjudge.ts`). After a round of results is stored, one transaction locks the rules and checks it is about, reads the newest results and the state of the alerts, and saves what starts and what ends, each with a row in `alert_events` that says when people are to be told. Because the newest results are read under the lock, two replicas that judge a failure and the pass after it cannot finish in the wrong order. If the round cannot be judged the runs are noted in `pending_evals` and looked at again a minute later.
2. **Tell** (`alerttell.ts`). The events that are due are put into words (`alerttext.ts`) and one message for each channel goes into `alert_outbox`, in one transaction with the note that the event has been told. This normally follows within a second; a timer picks up what a stopped replica left.
3. **Send** (`alertoutbox.ts`). Each alert has a lane for each channel, and a lane sends its messages one after the other, so _resolved_ cannot overtake _firing_. A message is claimed for two minutes at a time, so two replicas never send the same one, and one whose replica died is sent again.

Reminders and escalation (`alertremind.ts`), missed heartbeats, silent agents, objectives and alerts on a measure run on the leader's timers and use the same three steps.

### When results cannot be sent

A result that cannot be sent waits in the agent's spool directory, and goes out once sending works again, the newest first. Sending one twice does no harm: the control plane knows it by its job, keeps the first and answers the second the same way. So an answer that got lost costs a second, not a result.

When a request fails, the agent finds out what it failed for. An empty request tells whether there is a way to the control plane at all. If there is none, everything waits, and an empty request, after a quarter of a second at first and about every half a minute later, finds out when it is back; if anything else in the agent reaches the control plane first, the results follow within a second. If there is one, the reason was something in the request (a proxy's size limit, a firewall that dislikes what a page said), so the agent sends smaller ones until it has found the result. That one goes apart from then on, less and less often, and is given up after a day in which others could get through. No other result waits for it.

Agents get their schedule from the control plane, so no new checks start during an outage: those runs are a gap in the data (see [Operations](operations.md)).

### Pages that update themselves

An open page is told when something it shows may have changed instead of asking every few seconds. A new result, an alert that starts or stops, and a run being picked up or finishing make Postgres send `NOTIFY vantageprobe_changes` with the team and the checks involved (triggers from migration 092). Each replica keeps one connection listening (`listener.ts`), and `changehub.ts` passes the news to that team's open pages over a server-sent event stream (`GET /ui/events`): a check's page hears only of that check, the lists and the overview of everything, the alerts page of alerts. The page then asks `/ui/pulse` as before and changes what is different in place, so what anyone may see is decided by the same rules as without the stream.

Only a visible tab keeps a stream open (a browser allows a few connections to one server). While it is open the page still asks on its own once a minute; when the server cannot push (no listening connection, more than `UI_EVENT_STREAMS` streams on one replica, 5000 by default) `/ui/events` answers 204 and the page asks every 10 seconds as it always did. A reverse proxy in front must not buffer `text/event-stream` responses: the stream sends `X-Accel-Buffering: no` for nginx, and a comment every 25 seconds so an idle line is not closed.

The same connection hears of queued jobs and of hints for agents. One that hears nothing looks no different from one with nothing to hear: a firewall can drop it without a word, and a pooler in transaction mode never delivers anything. So every ten seconds the replica sends itself a word by way of another connection. While that does not arrive within five seconds it says so in its log, on `/readyz` and in `vantageprobe_notify_listener_up`, opens the connection again, and looks for work and changes on a timer in the meantime.

### The agent channel

Work still reaches an agent by its long-poll for jobs, which a `NOTIFY` already answers the moment a job exists. Everything else an agent used to ask about on a timer now arrives as it happens, over one WebSocket the agent opens to `GET /api/v1/agent/channel` on the same HTTPS address, with the same bearer token. The agent still connects out; nothing connects in.

Down the channel the control plane sends short hints, never data: *this run was cancelled*, *someone is watching this run*, *the team's tests changed*, *the team's trusted certificates changed*. On a hint the agent asks the same HTTP endpoint it always asked, so what it may see is decided by the same checks as before. A hint may reach any replica: it goes out as `NOTIFY vantageprobe_agent` and each replica passes it to the agents connected to it (`agentchannel.ts`, on the same listening connection). Up the channel the agent sends what used to be the busiest requests: the picture and steps of a run someone is watching, and the picture of a recording session.

The channel is an addition, not a dependency. The control plane offers it in the heartbeat; an older agent, an agent with `AGENT_CHANNEL=off`, or a proxy that does not pass WebSocket leaves the agent on HTTP as before (it checks for a cancel every second and a viewer every three, and tries the channel again with back-off). While the channel is up those checks still run every ten seconds in case a hint is lost. The control plane pings every 25 seconds, and the agent closes and reopens a channel that has been silent for 75.

### Live pictures

The picture of a run being watched and of a recording session changes several times a second and is worth nothing a few minutes later. It is kept in `live_frames` (migration 101), an `UNLOGGED` table: Postgres writes it without the write-ahead log, so it does not load replication, point-in-time recovery or WAL archiving, and after a crash the table starts empty, which loses only the current picture. Every replica reads it, which is why it stays in Postgres rather than in one replica's memory. Pictures are dropped when their run or session ends, and anything older than ten minutes is swept by the leader.

## What lives where in the control plane

| Layer | Files (in `controlplane/src/`) | Responsibility |
| --- | --- | --- |
| Edge | `app.ts`, `auth.ts`, `oidc.ts`, `scim.ts`, `ratelimit.ts`, `customdomains.ts` | Fastify setup, sign-in (basic, header SSO, OIDC), per-team scoping of every request, rate limits, status-page domains |
| Agent surface | `agentApi.ts`, `leasing.ts`, `agentchannel.ts`, `livestore.ts`, `framestore.ts`, `ingest.ts`, `resultjobs.ts`, `resultrows.ts`, `resultstore.ts`, `listener.ts`, `wake.ts`, `changehub.ts`, `dispatch.ts`, `heartbeat.ts` | Long-polling for work, accepting results and evidence, Run now, inbound heartbeat pings |
| Scheduling | `scheduler.ts`, `../queries.sql`, `leader.ts`, `partitions.ts` | What is due now, expiring stuck jobs, who is leader, monthly partitions |
| Decisions | `alertrules.ts`, `alertjudge.ts`, `alertevents.ts`, `alerts.ts`, `measurealerts.ts`, `endpointalerts.ts`, `baselines.ts`, `slo.ts`, `sla.ts`, `insights.ts`, `why.ts` | When something is wrong and when it is over; error budgets; correlated outages |
| Messages | `alerttell.ts`, `alerttext.ts`, `alertremind.ts`, `alertoutbox.ts`, `notify.ts`, `templating.ts`, `channelsettings.ts` | Who hears of it, in what words, in what order; reminders and escalation; trying again when a receiver is down |
| Interface | `ui.ts` (sign-in check, permissions, static files), `*routes.ts` (overview, checks, agents, runs, alerts, tests, variables, maintenance), `checkform.ts`, `pages.ts`, `*pages.ts`, `txview.ts`, `charts.ts`, `boards.ts`, `statuspage.ts` | Server-rendered pages, charts, the transaction timeline, custom boards, public status pages. `ui.ts` builds a shared kit (database, settings, page helper, current user) and hands it to each `*routes.ts` group |
| Platform | `db.ts`, `permissions.ts`, `audit.ts`, `secrets.ts`, `evidence.ts`, `s3.ts`, `storage.ts`, `config.ts` | Postgres access and row-level security, roles, tamper-evident audit, encrypted secrets, evidence storage, settings |

## How the database is used

```mermaid
flowchart TB
  subgraph truth["Source of truth"]
    CH["checks · check_agents · check_sites"]
    AG["agents"]
    JB["jobs<br/>one row per scheduled run"]
    RN["runs<br/>partitioned by month"]
    DT["run_steps · hops · run_requests · page_perf"]
  end
  subgraph derived["Kept by triggers (never written manually)"]
    PL["pair_last<br/>when each check+agent is next due"]
    SD["check_sites.next_due<br/>when each site check is next due"]
    RL["run_latest<br/>newest result per check+agent"]
    GEN["sched_gen<br/>something that can create a pair changed"]
  end
  RU["Hourly roll-ups<br/>long-range charts, SLA"]
  JB -- "insert / reschedule" --> PL
  JB --> SD
  RN -- "insert / correction" --> RL
  CH --> GEN
  AG --> GEN
  RN --> DT
  RN --> RU
```

Three habits keep it cheap as it grows:

1. **Derived state, not repeated scans.** The questions asked most often (what is due now, what did each agent last see) each have a small table kept current by a trigger on the table that changes, so reading them costs one row per pair, not a walk through history.
2. **Time is the partition key.** `runs` is split by month; old months are dropped whole, and hourly roll-ups carry the long view.
3. **The database tells the application when to look.** `NOTIFY` wakes a waiting agent when its job exists, and tells a connected agent of a cancel, a viewer or a change to its tests or certificates, so an idle fleet does not poll.

See [Scaling and sizing](scaling.md) for the numbers and a benchmark you can run.

## Why these choices

| Choice | Why | What it costs, and the alternative |
| --- | --- | --- |
| **PostgreSQL** for everything | One system to run, back up and restore; transactions across a result, its steps and its alert state; row-level security for team isolation; `LISTEN/NOTIFY`, partitioning and `SKIP LOCKED` queues are built in | Raw run history is not a column store: at tens of millions of runs a day a time-series or columnar store (TimescaleDB, ClickHouse) would be cheaper for long ranges. Roll-ups cover most charts; a separate analytics store would be a later addition, not a rewrite |
| **Go** for the agent | One static binary, small memory, easy cross-compilation (Linux, macOS, Windows), strong networking in the standard library, no runtime to install on a monitored host | Browser checks still need Chrome and Playwright (Node) next to it, so the container image is large |
| **TypeScript + Fastify** for the control plane | The same language as the Playwright tests and fixture; Fastify is fast, schema-friendly and small; a strict type checker catches a class of mistakes before they run | A single-threaded runtime: CPU-heavy work must stay out of the request path (it does: scheduling and roll-ups are SQL), and the next scaling step is more replicas |
| **Server-rendered UI**, small hand-written scripts | Fast first paint, no build pipeline for the interface, works behind strict proxies, one deployable | Page templates are split by area (`pages.*.ts`, re-exported from `pages.ts`); a component framework would suit a much larger team. The route handlers are already split by area (`*routes.ts`) |
| **Pull-based agents** | Works behind NAT and firewalls with no inbound rule; the control plane never holds credentials to reach into a network | Work starts as soon as it exists (`NOTIFY` answers the long-poll) and other news comes over a WebSocket the agent opens, so nothing needs inbound access; a proxy must pass WebSocket for the channel, and without it the agent falls back to asking over HTTP |
| **SQL as the scheduling core** (`queries.sql`) | Leasing, expiry and due-ness are set operations; they are atomic, inspectable and fast in Postgres, and any language could run them | Logic in the database needs migrations to change; the trade is that it cannot drift from the data |
| **Leader election by advisory lock** | No extra service: one replica runs the scheduler, another takes over in about five seconds | Background work is not spread across replicas (it is small by design) |
| **Evidence in object storage** | Large files stay out of the database and scale on their own; the S3 API works with SeaweedFS, Ceph, Garage or a cloud store | Another service to run when you outgrow local disk |
| **Own small libraries** (S3 signing, database wire protocols, template language) | No third-party SDK on the agent or in the control plane; fewer moving parts and no supply chain to track | More code to maintain than a dependency would be |

Design rules that hold everywhere:

1. **Agents pull.** Nothing connects in to an agent, so an agent can sit behind NAT or a firewall with only outbound HTTPS.
2. **Every query is scoped to the active team**, and Postgres row-level security enforces it a second time (see [Team isolation](authentication.md#team-isolation)).
3. **No third-party cloud services.** Fonts are served from the server, BGP data comes from public RIPE RIS through RIPEstat, and everything else is yours.
4. **Tests are code.** Playwright specs are git commits you edit in the UI, review, deploy and roll back.

## Where videos, traces and screenshots are stored

Failed browser runs keep evidence (screenshots, video, Playwright trace and HTML report), and so do runs whose browser settings ask for a filmstrip (a small picture after every step; off by default); a passing run also keeps the screenshots its test took on purpose, and only those, unless the browser settings say *Only when a run fails*; evidence of a passing run is kept for `ARTIFACT_KEEP_PASSED_DAYS` (default 2). The agent bundles it as a `.tar.gz` and uploads it to the control plane, which unpacks it on disk in `ARTIFACT_DIR` (`/artifacts`, the `artifacts` Docker volume), one folder per run: `/artifacts/job-<id>/`. Postgres holds only the path, so the folder is not in the database dump; `deploy/backup.sh` archives it separately. Folders older than `ARTIFACT_RETENTION_DAYS` (14) are deleted hourly (and the oldest first if `ARTIFACT_MAX_GB` is set; Settings, Storage shows what is stored), uploads over `MAX_ARTIFACT_MB` (200) are refused, and files are served only to members of the run's team. While the control plane is unreachable the agent keeps results and evidence in its own `SPOOL_DIR` (`/spool`, the `agent-spool` volume). Evidence goes out after its result, one archive at a time, and holds up no result. An upload may take as long as the line needs; one that stands still for two minutes is given up and tried again, later and later, for a day. Up to `SPOOL_EVIDENCE_MAX_MB` (256) of evidence may wait; the oldest is dropped first.

## Object storage and several replicas

Set `S3_ENDPOINT` and the control plane keeps evidence in the bucket (path-style, Signature V4, no SDK) instead of a folder: agents still upload to the control plane, which pushes to the store, so agents never hold bucket credentials. Pages and URLs are unchanged, files are streamed with `Range` support so videos seek, and they are only served to the run's team. Retention, the size cap and the Storage card in Settings work on the bucket using object times.

That makes the control plane stateless apart from Postgres and the bucket, so you can run several replicas behind a load balancer: `docker compose -f docker-compose.yml -f deploy/docker-compose.ha.yml up -d --scale controlplane=2` (two replicas, nginx, SeaweedFS). Every replica serves requests; the one holding a Postgres advisory lock (the leader) runs the scheduler, expiry, rollups and retention, and another takes over within about five seconds if it stops or loses the database. Things to know: the tests-code git repository (`TESTS_REPO_DIR`) must be on storage the replicas share; Postgres is one instance in the example (use your own cluster for a highly available database); every replica needs the same `SECRETS_KEY`. In the example SeaweedFS sits on a private `storage` network that only the control plane joins: its master, volume and filer ports have no sign-in, so agents (which run test code) must not reach them. If you turn on `S3_DIRECT_UPLOAD`, expose only the S3 port (8333) to agents, through `S3_PUBLIC_ENDPOINT`, never the others.

## Table partitioning

The tables that grow with every run, real-user view and device sample are partitioned by time, so a time-range query reads only the partitions it needs and retention drops whole partitions instead of deleting rows.

- **`runs` and its detail tables** (`run_steps`, `page_perf`, `hops`, `run_requests`, `visual_results`) are partitioned by month on the run's time (migrations 022 and 102). Each detail row carries its run's `org_id` and `ts`, written by whoever writes the row. Retention drops the months past `RUN_RETENTION_DAYS` for all six tables, then deletes the runs left in the month that straddles the cutoff; a trigger removes their detail rows in one statement per table, reading only that month. Because Postgres requires the partition key in every unique key, `runs` is keyed by `(uid, ts)` and each detail table by its run, its own key and `ts`; the detail tables have no foreign key to `runs`.
- **Real-user and device tables** (`rum_views`, `rum_errors`, `endpoint_samples`, `endpoint_app_minutes`, `endpoint_results`) are partitioned by day. Retention drops each day once all of it is past `RUM_RETENTION_DAYS` or `ENDPOINT_RETENTION_DAYS`, so a row can outlive its retention by up to a day; no rows are deleted one by one.
- **Row-level security** on a detail table is `org_id = app_org()` for a user who sees the whole team. A user limited to some folders also needs the run to be visible, found by its full key `(uid, ts)` in one partition. A detail row can only be written for a run the writer can see, with that run's time.
- `partition_plan` names every partitioned table, its unit and the autovacuum settings each partition gets (a partitioned parent cannot hold them): append-mostly partitions vacuum after inserts and analyze early. The scheduler creates the next partitions ahead of time, and a default partition per table catches rows outside every partition (a skewed clock, a backfill) so nothing is refused; retention clears old rows there one by one.
- A partition that a long query holds is not waited for: the drop gives up after a few seconds and tries again on the next pass. Each deferral increments `vantageprobe_partition_drops_skipped_total`; `VantageProbePartitionDropsStuck` fires when that keeps happening.

**Upgrading an existing install copies every row of these tables once inside the migration**, so run the upgrade in a quiet period if you keep large tables.
