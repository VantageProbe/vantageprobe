# Scaling and sizing

VantageProbe runs on a single small machine, and the work the control plane does follows what is *happening*, not how much exists.
This page says what that means, what to size, and how to measure it on your own hardware.

## How the work is kept small

| Work | Cost follows | How |
| --- | --- | --- |
| Starting scheduled runs (every second) | the runs that are **due now** | Each (check, agent) pair and each site-targeted check stores when it is next due; a tick reads only the rows that are due, through an index. It does not walk every check against every agent or read the job history. |
| Finding new pairs | **changes** to checks, agents and assignments | The assignments are walked when one of them changes (and once a minute as a safety net), not every second. |
| Results arriving | **requests**, not results | An agent collects the results that finish together (up to 50, after at most 250 ms) and sends them in one compressed request, once the control plane's heartbeat reply says it understands batches. Each result in a batch is judged on its own (stored, refused, or kept for a retry), and a result with evidence is still sent alone. Older agents and older control planes keep working with each other. |
| Agents waiting for work | **jobs queued** | A waiting agent request sleeps until Postgres announces a job for it (`LISTEN`/`NOTIFY`), on whichever replica it is connected to, and looks again every 10 seconds. An idle fleet costs almost nothing, and a queued run starts at once. |
| The overview, status pages, check page | the number of **(check, agent) pairs** | The latest result of each pair is a single row (`run_latest`), written by a trigger when a result arrives, so these pages never read the run history. |
| Raw history | **time** | Runs are partitioned by month and old months are dropped whole; hourly roll-ups keep the long view. Finished jobs are deleted after `JOB_RETENTION_DAYS` (default 1). |
| Evidence (videos, traces, screenshots) | your **object store** | Keep it in an S3-compatible bucket you host instead of local disk. |

Agents only ever make outbound requests, so adding a site is adding one container there; nothing connects in.

## What to size

- **Postgres** is the one stateful part and the first thing to give CPU, memory and fast disk. Put it on SSD. Results are small rows;
  evidence is large and belongs in the object store.
- **Control plane replicas.** More than one gives availability and spreads the web, API and agent traffic; one replica is elected leader
  for the scheduler and retention (see [Operations](operations.md)). Set `DB_POOL_MAX` so replicas together stay under Postgres'
  `max_connections` (each replica opens up to `DB_POOL_MAX`, default 20, plus one connection for job notifications and one for leader
  election).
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
