# Scaling and sizing

VantageProbe runs on a single small machine, and the work the control plane does follows what is *happening*, not how much exists.
This page says what that means, what to size, and how to measure it on your own hardware.

## How the work is kept small

| Work | Cost follows | How |
| --- | --- | --- |
| Starting scheduled runs (every second) | the runs that are **due now** | Each (check, agent) pair and each site-targeted check stores when it is next due; a tick reads only the rows that are due, through an index. It does not walk every check against every agent or read the job history. |
| Finding new pairs | **changes** to checks, agents and assignments | The assignments are walked when one of them changes (and once a minute as a safety net), not every second. |
| Results arriving | **requests**, not results | An agent sends a result the moment its check is over, and at most four requests a second: what finishes in between goes together, up to 100 results or 1 MB, compressed. Each result is judged on its own (stored, refused, or kept for another try), and evidence follows in a request of its own, so no result waits for a video. Results that arrive while others are being written, from any agent of the team, are stored together by the next transaction, with one statement per table. Older agents and older control planes keep working with each other. |
| Alert rules | **rounds of results**, not rules or results | The rules are read once for all the results a team's agents sent together, and the state of its alerts with them. A round in which nothing starts or ends takes three queries, however many rules and results there are. |
| Telling people | the alerts that **start or end** | Messages are sent in the background from a queue, never while an agent waits for its answer, and a receiver that hangs holds up only itself. |
| Agents waiting for work | **jobs queued** | A waiting agent request sleeps until Postgres announces a job for it (`LISTEN`/`NOTIFY`), on whichever replica it is connected to. An idle fleet costs almost nothing, and a queued run starts at once. Each replica checks every 10 seconds that announcements do arrive; while they do not, waiting requests look once a second. |
| Handing out jobs | **rounds of requests**, not jobs | An agent asks for as many jobs as it has free slots. What a team's agents ask while others are being answered is answered together by the next transaction: one statement takes the jobs through an index that holds only what is waiting, and each check is read and filled in once however many agents run it. Older agents get one job at a time, as before. |
| The overview, status pages, check page | the number of **(check, agent) pairs** | The latest result of each pair is a single row (`run_latest`), written by a trigger when a result arrives, so these pages never read the run history. |
| Raw history | **time** | Runs are partitioned by month and old months are dropped whole; hourly roll-ups keep the long view. Finished jobs are deleted after `JOB_RETENTION_DAYS` (default 1). |
| Evidence (videos, traces, screenshots) | your **object store** | Keep it in an S3-compatible bucket you host instead of local disk. |

Agents only ever make outbound requests, so adding a site is adding one container there; nothing connects in.

## What to size

- **Postgres** is the one stateful part and the first thing to give CPU, memory and fast disk. Put it on SSD. Results are small rows;
  evidence is large and belongs in the object store.
- **Control plane replicas.** More than one gives availability and spreads the web, API and agent traffic; one replica is elected leader
  for the scheduler and retention (see [Operations](operations.md)). Set `DB_POOL_MAX` so replicas together stay under Postgres'
  `max_connections` (each replica opens up to `DB_POOL_MAX`, default 20, and one more that listens for notifications).
- **Browser checks** are the expensive checks: a real browser per run. Size agents by how many browser checks run at once, not by the
  number of checks. An agent runs `MAX_CONCURRENT` plain checks at a time (default 20) and `BROWSER_SLOTS` browsers at a time (default 1); add
  agents, or raise `BROWSER_SLOTS` on a machine with the memory for it. The control plane starts only one browser check at a time per agent,
  the one that has waited longest first, so start times spread out and runs do not wait for each other; when the checks asked of an agent
  add up to most of its time, the agent says so on the Agents page.
- **Rates.** A rough planning number: results per second = pairs ÷ average interval. 20,000 pairs at 60 seconds is about 330 results a
  second across the fleet.

## Measure it

`deploy/scale-bench.mjs` fills a **scratch** database with fake agents, checks and runs and times the queries that matter most:

```
createdb vantageprobe_bench
cd controlplane && npx tsc -p . && cd ..
DATABASE_URL=postgresql://user:pw@localhost/vantageprobe_bench node deploy/scale-bench.mjs --agents 1000 --checks 3000 --runs 2000000
```

It refuses a database whose name does not contain `bench` or `scale`. It reports the scheduler tick, the overview, a job lease, the check page, the hourly and daily rollup passes, a check's trend, the Prometheus scrape (`/metrics`), the numbers on Settings → Storage, the networks pages, Explore questions over runs, visitors and devices, and the "Beyond your agents" card on a check page, and
with `--assert` it fails when one exceeds a limit; CI runs it that way against a generated fleet on every change. Results depend on your hardware, so run
it on yours before sizing.

## What a result costs

Measured with `deploy/ingest-bench.mjs` and `pg_stat_statements` on a 4-core virtual machine that also ran Postgres and the simulated agents (so these are floors for a real server, not a ceiling), against databases holding 160,000 to 800,000 runs:

- **A plain result** (a check with no browser) costs about 3 ms of database time when every agent runs one check at a time, job and alert rules included, and less than 1 ms when each runs 20: the more there is to do, the more of it is done together. One replica got through about 750 checks a second with 100 agents working nonstop, one check at a time (45,000 a minute), and about 2,500 a second when each agent ran 20 at a time (`--batch 20`). With agents from before that, which ask for one job at a time (`--one-by-one`), the second figure was about 1,500. The control plane process was the limit, not the database, so more replicas move that ceiling, and the cost of each round trip is much smaller on a normal Linux host than on a sandboxed one.
- **A browser result with 500 requests** writes 500 rows to `run_requests`, about 9 ms of database time, and about 250 bytes a row with its indexes, so about 125 KB of database per run. A browser check every 5 minutes is 288 runs a day, so **about 36 MB a day per check**, and at the default 90 days of retention that is about 3 GB a check, or about 300 GB for 100 of them. If that is more than you want to keep, lower `MAX_REQUESTS_PER_RUN`, shorten `RUN_RETENTION_DAYS`, or run browser checks less often. Whole months are dropped as partitions, so the cost of old data is disk, not delete time.
- **Alert rules** cost almost nothing while all is well: about 0.02 ms a result with one rule on every check. Only a result that looks bad, or one for a check that has an alert firing, has its earlier results read (as many as the rule counts, and for a rule that needs a quorum one row per agent). A baseline rule's two-week history is computed once and kept for `BASELINE_CACHE_SECONDS`, not on every result.

## Several replicas on one database

`deploy/ingest-bench.mjs --replicas N` starts N real control plane processes (the same `server.js` a deployment runs) on one database and spreads simulated agents across them, each sending compressed batches of 10 results, and reports results per second and errors. Use it to check that replicas cooperate (leader election, batches, job notifications across
processes) and to find the ceiling of your own hardware, with Postgres on its own machine for a realistic figure.

## Limits worth knowing

- Roll-ups, retention and the scheduler run on the leader only; they are cheap, but they are not spread across replicas.
- A site with several hundred agents on a single team will make the overview long. Use tags and groups to keep the views focused.
- Explore answers a range of more than two days from the hourly rollups, and a range of 28 days or more a day per point from the daily rollups,
  so its cost grows with the number of check-and-agent pairs, not with runs. Percentiles (p50 to p99) cost the most, because each
  rollup row carries a summary of its run times that has to be merged. With 6,000 pairs, measured on a small test machine: failures over 30 days
  about 1 s, availability over 7 days about 2 s, p95 over 30 days grouped by site about 5 s, and p95 over 7 days grouped by site about 8 s. Narrowing
  the question to a check or a group makes it proportionally cheaper (p95 of one check over 30 days took about 1.5 s on the same machine). Visitor
  questions read the raw page views: LCP p75 by page over 7 days took about 2 s with 2 million views.
- Rate limits and the custom-domain map for status pages are kept in memory per replica, so replicas can disagree briefly.
- The audit log is one hash chain, so writes take turns: each event is committed under a database lock. Measured on a small test machine, 2,000
  events written at once took 1.5 s (about 1,400 a second), far more than people and API scripts change settings. A bulk import of a thousand
  checks adds about a second of audit writing. If a script ever outpaces that, events wait their turn rather than fail.
