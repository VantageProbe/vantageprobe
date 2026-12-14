# Workflows

A workflow is what happens after an alert opens or recovers: look something up, call another service, choose a way depending on the answer, wait, tell a channel. You draw it on a canvas under **Monitor → Workflows**.

<p align="center"><img src="img/workflows.png" alt="A workflow on the canvas after a test run: each step marked with what it would do" width="640"></p>

A workflow starts when an alert in its scope changes state. The scope is the kind of change (opens, recovers, or both), optionally narrowed to one alert rule, one check, a tag or a kind of check. Alerts that are muted, and repeat reminders of a problem that was already announced, do not start workflows. One alert starts a workflow once: a second opening while the first run is still going does nothing.

## Steps

| Step | What it does |
| --- | --- |
| **Request** | Calls an address with a method, headers and a body. Any part of the answer can be kept under a name (a path such as `result.id` or `items[0].number`). A 2xx answer follows the *ok* line, anything else the *failed* line. |
| **Lookup** | The same as a request, written as a question: a GET whose answer is kept for the steps after it. |
| **Condition** | Compares a value with another (is, is not, contains, matches, is empty, is not empty, greater, less) and follows *yes* or *no*. |
| **Wait** | Pauses up to an hour. It can stop the run if the alert has recovered by then. A waiting run is kept in the database, so a restart does not lose it. |
| **Notify** | Sends a message to one of the alert channels. |
| **Ask a model** | Sends a question, written with the same fields, to the team's language model (see [the model connection](ai.md)) and keeps the answer as `{{<step>_text}}`: summarise a failure for a ticket, classify its severity, choose a branch with a condition after it. Credentials are hidden before anything is sent. A test run shows the question and does not send it. |

Connect steps by dragging from the round handle under a step to the step that comes next, or choose it in the panel. A step with two outcomes has two handles. Connections cannot lead back to an earlier step, so every run ends. A step that fails and has no *failed* line records the run as failed.

## Using values

Every text field can use the alert's fields (`{{check}}`, `{{error}}`, `{{link}}`, `{{severity}}`; the same list as alert templates), what earlier steps kept, and secrets.

- A step called *Find ticket* that kept `id` makes `{{find_ticket_id}}` available to later steps. Every request also keeps `status`, `ok` and `body`.
- `{{secret.NAME}}` is filled in from the team's secrets when the request is sent. Secrets are never written into the record of a run: it shows the address and body as written, with the reference, not the value.
- In a JSON body, values are escaped for JSON, so a quote in an error message cannot break the request.

## Safety

- Requests go through the same destination checks as alert channels: link-local addresses (cloud metadata) are always refused, and private addresses when `WEBHOOK_BLOCK_PRIVATE` is on.
- A request waits at most 10 seconds and is retried up to twice on a server error. A run stops after 60 steps. A workflow has at most 40 steps.
- Creating and changing workflows needs the *Create and edit alerts* permission; seeing them and their runs needs *See alerts*. Every change is in the audit log.

## Trying a workflow

**Test run** runs the workflow with sample data and sends nothing. Each step shows what it would have sent, with the values filled in, and a condition follows both of its lines so every step can be seen. The run is kept with the others.

## Run history

The workflow's page lists its runs with every step's result, duration and error, so a failed ticket call can be seen without reading logs.

## As code

Workflows are in the API (`/api/v1/org/workflows`, with `/runs` and `/test`) and in the Terraform provider as `vantageprobe_workflow`, so they can be reviewed and rolled out like everything else. The graph is the same JSON the canvas saves; draw it once, read it with `GET /workflows/{id}`, and keep it in your repository.
