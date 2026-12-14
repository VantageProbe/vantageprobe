# Real users

The browser checks measure from your own agents in a controlled setting. **Real users** adds what people actually experience: the Core Web Vitals reported by the browsers of the people who visit your site, shown beside the browser checks for the same site.

## Add a site

1. Open **Real users** and add a site: a name, and the sites allowed to report (one per line: `shop.example.com`, a host with a port, or `*.example.com` for every subdomain).
2. Copy the snippet from the site's page into the `<head>` of the pages to measure:

   ```html
   <script async src="https://vantageprobe.example.com/rum.js" data-key="SITE_KEY"></script>
   ```

   `data-sample="0.25"` reports one visit in four.
3. Reports arrive when visitors leave or hide a page. The site's page shows, for the period you pick (24 hours, 7 days or 30 days):
   - **The headline numbers**: visits, the share with a good experience (the largest paint, the slowest interaction and the layout shift all good), LCP and page load at the 75th percentile, and the share of visits that hit a script error.
   - **Visits over time**, as bars coloured by how the LCP of that stretch rates, so a bad hour stands out.
   - **Core Web Vitals** at the 75th percentile (the figure Google judges a site by) with how many visits were good, fair and poor.
   - **Who is affected**: the same figures split by page, device, browser, system, connection or how the page was reached, so you can see that, say, Safari on iOS is slow while everything else is fine.
   - **Script errors**: JavaScript errors and unhandled promise rejections, grouped by message, with how often, where and when last.

Next to each metric is the median from the browser checks whose target is the same host over the same period, so a gap between the two points at devices, networks or content your checks do not see. A check needs the host to match exactly; a wildcard site has no synthetic comparison.

The link runs the other way too. The site's page lists the HTTP, API and browser checks of its hosts, and each of those checks has a **Beyond your agents** section in its Performance tab. That section shows the visitors' 75th percentile for the check's own path, or for the whole site when nobody visited that path in the last day, beside the check's own 75th percentile (the same measure, as Core Web Vitals use) and its median. When an app on the Endpoints **Apps people use** list covers the check's host, as an exact domain or a wildcard, the section also shows employees' requests, errors and response time from their own devices. The Apps list names the checks of each app.

<p align="center"><img src="img/beyond.png" alt="On a check's page: real visitors' web vitals beside the check's own, and employees' response times beside the check's" width="720"></p>

## Reachability

Visitors' browsers must be able to reach `/rum.js` and `/rum/v1` on your control plane. If the interface is only reachable inside your network, publish just those two paths through your reverse proxy (nothing else is needed from outside), or put the control plane's public address in `PUBLIC_URL` and expose it. The pages you measure must allow the script and the report in their Content Security Policy (`script-src` and `connect-src` for the control plane's address).

## What is collected

Per visit, once: the page's path, the largest contentful paint, layout shift, interaction latency, first contentful paint, time to first byte and the load event, how the page was reached (navigate, reload, back/forward), a device class (mobile, tablet or desktop), the family of browser and system (Chrome, Safari, Windows, iOS and so on), the connection type the browser reports, and how many JavaScript errors the visit hit, with up to three of their messages.

- **No identifier of a person.** The snippet sets and reads no cookie and uses no storage. The server stores no IP address and no user agent: the snippet works out the browser and system family itself and sends only that, and the server keeps it only if it is one of a short list (anything else is stored as "Other"). Error messages are shortened to 120 characters, with email addresses, query strings, long numbers and long hexadecimal ids taken out, before they are stored. The path is stored without query string or fragment, and numeric, UUID and long hexadecimal segments become `:id` (`/orders/4411/track` is stored as `/orders/:id/track`).
- **Opt-out.** Browsers that send Do Not Track or Global Privacy Control send nothing.
- **Retention.** Reports and errors are kept for `RUM_RETENTION_DAYS` (default 30), then deleted a whole day at a time, so the oldest day can stay up to a day longer. Explore says so when you ask for a longer period than is kept.

## Protection of the public endpoint

`/rum/v1` is open to the internet, so it is strict.

- A report needs the site's key and an `Origin` header from one of the site's allowed sites. Everything else is ignored with a plain 204, so the endpoint tells a prober nothing about which keys exist. The key is public by design; it identifies the site, and the origin check is what keeps other sites out. A server-side script can set any `Origin`, so treat the numbers as a measurement, not as proof.
- Bodies over 2 KB are refused. Every number is bounded and reports without a usable measurement are dropped.
- One address may send `RUM_RATE_PER_MIN` reports a minute (default 300) and one site `RUM_SITE_RATE_PER_MIN` (default 6000); beyond that reports are dropped (429 for an address). Limits are per server process. A site reports at most 200 distinct pages; further pages are counted under `(other)`.
- Reports are written in small batches once a second. A server restart can lose the last second.
- Changes to a site (its allowed sites, turning it off, a new key) reach other replicas within a minute.

**Make a new key** if a key is being abused; the old one stops working at once on that server. **Stop accepting reports** keeps the site and its history.

A site's permissions follow *Checks and results*: everyone who can see checks can see this page, and the people who can edit checks can add, change and delete sites.
