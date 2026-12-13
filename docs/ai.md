# Model connection and Argus

A language model can do two things in VantageProbe: answer a question inside a [workflow](workflows.md) (the *Ask a model* step), and answer questions about your checks in **Argus**, the assistant behind the *Ask Argus* button at the corner of every page (or Ctrl or Cmd with J, or *Ask Argus* in the command palette). Both use one connection that an admin sets up under **Settings → Model connection**. It is off until it is switched on.

## Connecting

You give an address, a model name and, if the service needs one, the name of a team secret that holds the key. The connection speaks the common chat-completions format, so any service or local server that offers it works; no provider is built in. The address is the one before `/chat/completions`, for example `https://models.example.com/v1`. *Save and test* asks the model for one word and shows what it said, without switching the connection on.

Requests follow the same destination rules as alert channels (`WEBHOOK_BLOCK_PRIVATE`), so a model on your own network works when private addresses are allowed.

## What leaves the installation

Nothing, while the connection is off. When it is on:

- **A workflow step** sends the question you wrote, with the alert's fields and earlier steps' values filled in.
- **Argus** sends what the person types, and what its read-only questions return: check names, recent results and errors, alert states.

Before anything is sent, text that looks like a credential is hidden: bearer and basic authorization values, API keys and tokens, JWTs, `password=`/`token=` pairs and long hex strings. That is a safety net, not a guarantee: choose a service you trust with your failure details, or run the model yourself. At most 30 requests a minute are sent per team.

## Argus

Argus knows which page you are on: asked "why did this fail?" on a run, it looks at that run and its check. It suggests questions that fit the page, and failed runs and firing alerts have an *Explain with Argus* button that asks the obvious question for you. Answers are formatted, and come with links to the runs and checks they are based on.

It does not see the database. It can ask a few read-only questions: the list of checks and their latest results, a check's summary over a period (runs, failures, availability, median and 95th percentile time, latest failures), recent failed runs, firing alerts and one run. Each is limited to the asking person's team and to a bounded amount of data. It names the runs and checks its answer is based on and links to them. It cannot change anything.

People limited to some groups do not get Argus, since its questions cover the whole team. An admin can hide Argus from everyone with the checkbox on the settings page without turning off workflow steps.
