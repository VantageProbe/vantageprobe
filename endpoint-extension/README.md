# VantageProbe app experience

A browser extension that measures how the apps your team chose perform for the person using the browser, and hands the numbers to the VantageProbe endpoint agent on the same computer.

- **Chosen domains only.** The team lists the domains (Endpoints → Apps people use). The extension asks the person to allow each one, and the browser lets it see nothing else. The control plane drops anything reported about a domain that is not on the list.
- **Counts and timings only.** Per domain and minute: requests, failures, and how long the first byte and the whole answer took. No pages, no addresses beyond the domain, no headers, cookies or content.
- **Local only.** It talks to the agent over `127.0.0.1` (port 17621 unless `ENDPOINT_BRIDGE_PORT` says otherwise). The agent refuses everything that is not a browser extension.

Load it unpacked at `chrome://extensions` (Developer mode), or use `vantageprobe-app-experience.zip` from the release. Then open its popup and press **Allow** next to each app.

Tests: `node --test endpoint-extension/test/` (the measuring), and `node endpoint-extension/test/browser.mjs` (real Chromium, a fake agent and a local site).
