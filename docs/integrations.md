# Changes, diagnosis and OpenTelemetry

Three features that connect VantageProbe to the rest of your engineering workflow.

## Changes: did the deploy make it worse?

Record a deploy, a configuration change or an incident once, and VantageProbe uses it everywhere:

- it is drawn as a marker on the charts of every check it touches;
- an alert that fires within an hour of it says so (`Recent changes: deploy "v1.4.2" (14 min ago)`), and so does the run page;
- **Changes** (sidebar) gives each change a **release gate**: did any check it affects get worse? Click a change for the details.

Record changes from CI:

```sh
vantageprobe change --title "deploy checkout v1.4.2" --tag checkout --link https://github.com/acme/shop/releases/tag/v1.4.2
```

or with the API (`POST /api/v1/org/changes`, JSON: `title`, `kind` (`deploy`, `config`, `incident`, `other`), at most one of `tag`, `group` or `check` to limit what it affects (none = every check), optional `url`, `detail`, `ts`). `GET /api/v1/org/changes?impact=1` returns each change with simple before-and-after numbers.

### Release gates

The gate compares, for every check the change affects, the runs in the hour before it with the runs in the half hour after it. Only agents that ran on both sides count, so a new location added during the deploy is not mistaken for the deploy. Runs in maintenance windows and runs started by hand are left out.

- **Failures:** Fisher's exact test on failed runs before against after.
- **Time:** a Mann–Whitney test on how long passed runs took, each divided by its own agent's median before the change, so a far-away agent does not look like a slow release.
- **Many checks:** the p-values are corrected with Holm's method across every check of the change, so a change that touches fifty checks does not fail by chance.
- **Size:** a check counts as worse only when the difference is also large enough to matter: at least 2 points more failed runs, or runs at least 20% and 50 ms slower. Improvements are tested the same way and reported, but never fail a gate.

The gate is `pending` while the window after the change is still open, `fail` as soon as a check got worse (even before the window closes), `pass` once the window has closed with no check worse, and `inconclusive` when no check had enough runs (5 on each side by default). The change page shows every check with its numbers before and after, the p-values and a sentence saying why, and lets you widen the windows.

In CI, record the deploy and wait for its gate:

```sh
vantageprobe change --title "deploy checkout v1.4.2" --tag checkout --gate      # exit 0 pass, 1 worse, 3 too few runs or timed out
vantageprobe gate <change-id> --before 120 --after 45 --min-runs 10           # or gate a change recorded earlier
```

Over the API: `GET /api/v1/org/changes/{id}/gate?before=60&after=30&min_runs=5`. A gate is only as sharp as the runs it sees: a check that runs every minute from three agents gives 90 runs in half an hour, one that runs every 15 minutes gives 2, so give the checks you gate on a short interval.

## What an alert points at

Alerts and the run page include a short explanation built from data VantageProbe already has, and state only what it shows:

- **Who is affected.** Every agent failing means the problem is at or near the service; only one site failing while others succeed means it is on the path from that site.
- **Which step is slow.** Step timings (DNS, connect, TLS, first byte, download, or the steps of a browser test) against what that agent normally sees for the check over the last week.
- **What the error means.** Name not resolved, connection refused, TLS handshake failed, no route, timed out, connection cut.

In message templates use `{{why}}` and `{{changes}}`; the default message appends them when they have something to say.

## Prometheus

`GET /metrics` with `METRICS_TOKEN` serves every team; a team's own API token serves `/api/v1/org/metrics`. Every series about a check carries the same labels: `team`, `check`, `type`, `group`, `agent`, `site`.

| Series | Type | What it is |
|---|---|---|
| `vantageprobe_check_runs_total`, `vantageprobe_check_failures_total` | counter | Runs and failed runs per check and agent (on-demand runs and runs in maintenance are not counted) |
| `vantageprobe_check_run_duration_seconds` | histogram | How long runs took, 5 ms to 2 minutes |
| `vantageprobe_check_phase_duration_seconds` | histogram | Each phase, labelled `phase`: `dns`, `connect`, `tls`, `wait`, `download` and the stages other kinds of check report |
| `vantageprobe_check_up`, `vantageprobe_check_duration_seconds`, `vantageprobe_check_last_run_timestamp_seconds` | gauge | The latest run |
| `vantageprobe_check_availability_ratio` (24 h), `vantageprobe_check_flaky_ratio` (7 days) | gauge | Shares of runs |
| `vantageprobe_check_packet_loss_ratio`, `vantageprobe_check_path_jitter_seconds`, `vantageprobe_check_path_hops` | gauge | The network path in the latest run |
| `vantageprobe_check_proxy_loss_ratio`, `vantageprobe_check_proxy_latency_seconds`, `vantageprobe_check_proxy_jitter_seconds` | gauge | The proxy, when the run went through one |
| `vantageprobe_check_lcp_seconds`, `_fcp_seconds`, `_page_ttfb_seconds`, `_inp_seconds`, `vantageprobe_check_cls` | gauge | Web Vitals of the slowest page in a browser check's latest run |
| `vantageprobe_rum_page_views`, `vantageprobe_rum_errors`, `vantageprobe_rum_lcp_seconds`, `_inp_seconds`, `_ttfb_seconds`, `_fcp_seconds`, `_load_seconds`, `vantageprobe_rum_cls` | gauge | Real users in the last hour, per site and kind of device; vitals are the 75th percentile |
| `vantageprobe_device_up`, `_wifi_signal_ratio`, `_wifi_rssi_dbm`, `_gateway_latency_seconds`, `_gateway_loss_ratio`, `_vpn_gateway_latency_seconds`, `_vpn_gateway_loss_ratio`, `_dns_seconds`, `_vpn`, `_cpu_ratio`, `_memory_ratio` | gauge | Each employee device's latest sample, labelled `device` and `group` |
| `vantageprobe_device_test_up` | gauge | The latest run of each endpoint test on each device |
| `vantageprobe_app_requests`, `vantageprobe_app_errors`, `vantageprobe_app_devices`, `vantageprobe_app_response_seconds`, `vantageprobe_app_ttfb_seconds` | gauge | What employees' browsers saw of each app in the last hour |
| `vantageprobe_agent_up`, `vantageprobe_alert_firing`, `vantageprobe_jobs_pending`, storage series | gauge | The system itself; see [Operations](operations.md) |
| `vantageprobe_check_info`, `vantageprobe_agent_info`, `vantageprobe_device_info` | gauge, always 1 | Descriptions: a check's name, tags and environment; an agent's cloud provider, region, location and version; a device's system and connection |

The counters are kept in the database, so they survive restarts and every replica answers a scrape with the same numbers. Some queries:

```promql
# p95 run time of each check over the last hour, from every agent
histogram_quantile(0.95, sum by (check, le) (rate(vantageprobe_check_run_duration_seconds_bucket[1h])))

# failure rate by site
sum by (site) (rate(vantageprobe_check_failures_total[15m])) / sum by (site) (rate(vantageprobe_check_runs_total[15m]))

# time waiting for the server, p95, for checks tagged checkout
histogram_quantile(0.95, sum by (le) (
  rate(vantageprobe_check_phase_duration_seconds_bucket{phase="wait"}[30m])
  * on (team, check) group_left (tags) vantageprobe_check_info{tags=~"(.*,)?checkout(,.*)?"}))

# failures by cloud region
sum by (region) (rate(vantageprobe_check_failures_total[15m]) * on (team, agent) group_left (region) vantageprobe_agent_info)
```

A ready Grafana dashboard built on these is in [`deploy/grafana-dashboard.json`](../deploy/grafana-dashboard.json).

## OpenTelemetry

Set `OTEL_EXPORTER_OTLP_ENDPOINT` and every result is pushed to your collector (OpenTelemetry Collector, Grafana Alloy, Tempo, the Datadog Agent, Honeycomb and others) over OTLP/HTTP with JSON encoding.

Every point and span carries `vantageprobe.check`, `vantageprobe.check.name`, `vantageprobe.check.type`, `vantageprobe.team`, `vantageprobe.agent` and `vantageprobe.site`, plus `vantageprobe.check.group`, `vantageprobe.check.tags` (comma-separated), `cloud.provider` and `cloud.region` when they are set.

| Signal | Name | What it is |
|---|---|---|
| Metric (histogram, ms, delta) | `vantageprobe.check.run.duration` | One point per run, so the backend can work out true percentiles over any window |
| Metric (gauge, ms) | `vantageprobe.check.duration` | The run's time |
| Metric (gauge, 1 or 0) | `vantageprobe.check.success` | Whether it passed |
| Metric (gauge, ms) | `vantageprobe.check.step.duration` | Each step or phase, labelled `vantageprobe.step` |
| Metric (gauge) | `vantageprobe.check.network.loss` (%), `.network.jitter` (ms), `.network.hops` | The network path |
| Metric (gauge) | `vantageprobe.check.proxy.loss` (%), `.proxy.latency` (ms), `.proxy.jitter` (ms) | The proxy, when the run went through one |
| Metric (gauge) | `vantageprobe.check.page.lcp`, `.fcp`, `.ttfb`, `.inp` (ms), `.cls` | Web Vitals of the slowest page |
| Span | `check <slug>`, status error on failure | The run, with `vantageprobe.run`, the request count and, when the path was known as the run ended, its loss and hops (a path that arrives later is in the metrics) |
| Span, child of the run | The step or phase name | Each step of a browser test at the time it ran, or each phase (DNS, connect, TLS, wait, download) one after another; the step that was running when a run broke is marked as the error |
| Span, child of its step | `GET shop.example.com` | Each request the run made (up to 300 per run): `http.request.method`, `url.full` without its query string, `server.address`, `http.response.status_code`, and its DNS, connect, TLS, wait and download times |

A trace backend draws a run the way its page does: the steps, and under each step the requests it made.

When a check has **Send a traceparent header** enabled, the span carries the trace id that run sent to your services, so the synthetic run and your application's own spans for those requests are in one trace: find a slow run in your tracing tool, or start from a trace and open the run (set `TRACE_URL_TEMPLATE`). Results are buffered and retried if the collector is unreachable (the oldest are dropped past 10,000 pending), and export problems never affect monitoring.
