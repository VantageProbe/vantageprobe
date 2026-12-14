import type { FastifyInstance, FastifyReply } from 'fastify';
import { settingsTabs } from './pages.kit';
import { baseUrlFor, type Config } from './config';
import { ENDPOINTS, TAGS, type Endpoint, type Field } from './apidocs';
import { esc, html, layout, raw, type Raw } from './views';

const SAMPLE: Record<string, unknown> = {
  string: 'example',
  integer: 60,
  number: 99.9,
  boolean: true,
  array: [],
  object: {},
  uuid: '3f2c9d1e-7a41-4b6e-9c3a-5d2e8f10a4b7',
  datetime: '2026-11-26T14:03:09Z',
};
const sampleValue = (x: Field): unknown => {
  if (x.values?.length) return x.values[0];
  if (x.name === 'check' || x.name === 'channel') return 'checkout-flow';
  if (x.name === 'url') return 'https://hooks.example.com/…';
  return SAMPLE[x.type];
};

/** A copy-and-paste curl for one endpoint: required fields filled with plausible values. */
export function curlFor(base: string, e: Endpoint): string {
  const path = e.path.replace(/\{(\w+)\}/g, '<$1>');
  const required = (e.query ?? [])
    .filter((q) => q.required)
    .map((q) => `${q.name}=${encodeURIComponent(String(sampleValue(q)))}`);
  const url = `${base}/api/v1/org${path}${required.length ? `?${required.join('&')}` : ''}`;
  const parts = [
    `curl ${e.method === 'GET' ? '' : `-X ${e.method} `}"${url}"`.replace('curl "', 'curl "'),
    `-H "Authorization: Bearer $VANTAGEPROBE_TOKEN"`,
  ];
  if (e.body) {
    const sample = Object.fromEntries(
      e.body.filter((x) => x.required).map((x) => [x.name, sampleValue(x)]),
    );
    parts.push(`-H "Content-Type: application/json"`, `-d '${JSON.stringify(sample)}'`);
  }
  return parts.join(' \\\n  ');
}

/** Text with `code` in backticks, escaped. */
const inline = (t: string): Raw => raw(esc(t).replace(/`([^`]+)`/g, '<code>$1</code>'));

const BADGE: Record<string, string> = { GET: 'get', POST: 'post', PUT: 'put', DELETE: 'del' };
const typeName = (x: Field) =>
  x.type === 'uuid' ? 'uuid' : x.type === 'datetime' ? 'ISO time' : x.type;

const table = (title: string, rows: Field[]): Raw =>
  html`<h4>${title}</h4><table class="apit"><tbody>${rows.map(
    (
      x,
    ) => html`<tr><td class="mono nw">${x.name}${x.required ? html` <span class="req" title="Required">*</span>` : ''}</td><td class="nw mut">${typeName(x)}</td>
  <td>${inline(x.desc)}${x.values ? html`${/[.!?)]$/.test(x.desc) ? '' : '.'} <span class="mut">One of ${x.values.map((v, i) => html`${i ? ', ' : ''}<code>${v}</code>`)}.</span>` : ''}</td></tr>`,
  )}</tbody></table>`;

function endpoint(base: string, e: Endpoint): Raw {
  const id = `${e.method.toLowerCase()}-${e.path.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '')}`;
  const write = e.method !== 'GET' || e.admin;
  const ok = e.status ?? 200;
  return html`<section class="ep" id="${id}" data-q="${(e.method + ' ' + e.path + ' ' + e.summary + ' ' + (e.desc ?? '') + ' ' + [...(e.body ?? []), ...(e.query ?? [])].map((x) => x.name).join(' ')).toLowerCase()}">
    <details><summary><span class="mth ${BADGE[e.method]}">${e.method}</span><span class="mono pth">/api/v1/org${raw(esc(e.path).replace(/\{(\w+)\}/g, '<i>{$1}</i>'))}</span><span class="sum">${e.summary}</span>${write ? html`<span class="chip" title="A viewer token is refused">Admin token</span>` : ''}</summary>
      <div class="epbody">
        ${e.desc ? html`<p>${inline(e.desc)}</p>` : ''}
        ${e.params?.length ? table('Path', e.params) : ''}${e.query?.length ? table('Query', e.query) : ''}${e.body?.length ? table('JSON body', e.body) : ''}
        <h4>Example</h4><pre class="code" data-copy>${curlFor(base, e)}</pre>
        <h4>Response <span class="chip">${ok}</span></h4>
        ${e.example !== undefined ? html`<pre class="code">${JSON.stringify(e.example, null, 2)}</pre>` : e.text ? html`<pre class="code">${e.text}</pre>` : html`<p class="mut">${ok === 204 ? 'No content.' : 'A JSON object describing the result.'}</p>`}
      </div></details></section>`;
}

export function apiDocsPage(base: string, user: Parameters<typeof layout>[1], rate: number) {
  return layout(
    'API reference',
    user,
    '/api-docs',
    html`
    <div class="head"><div><h1>API reference</h1><div class="sub">Everything the team API can do, for scripts, CI and your own tools. ${ENDPOINTS.length} endpoints.</div></div>
      <div class="inl"><a class="btn" href="/api/v1/openapi.json" target="_blank" rel="noopener">OpenAPI document</a></div></div>
    ${settingsTabs(user, 'api')}
    <div class="apigrid">
      <nav class="apinav card" aria-label="API sections"><input type="search" id="apiq" placeholder="Search endpoints…" aria-label="Search endpoints"><ul>
        <li><a href="#start">Getting started</a></li>${TAGS.map((t) => html`<li><a href="#tag-${t.id}">${t.name}</a> <span class="mut">${ENDPOINTS.filter((e) => e.tag === t.id).length}</span></li>`)}<li><a href="#other">Other endpoints</a></li></ul></nav>
      <div class="apimain">
        <div class="card" id="start"><h2>Getting started</h2>
          <p><b>1.</b> Create a token under <a href="/settings">Settings</a>, API tokens (shown once). <b>2.</b> Send it as a bearer token to <span class="mono">${base}/api/v1/org</span>:</p>
          <pre class="code" data-copy>export VANTAGEPROBE_TOKEN=cs_…
curl "${base}/api/v1/org/whoami" -H "Authorization: Bearer $VANTAGEPROBE_TOKEN"</pre>
          <ul class="tight">
            <li><b>Scope.</b> A token belongs to one team and only ever sees that team. <span class="chip">Viewer</span> tokens may use <code>GET</code>; <span class="chip">Admin</span> tokens may change things.</li>
            <li><b>Format.</b> JSON in and out (<code>Content-Type: application/json</code>); times are ISO 8601 in UTC; ids are UUIDs. Things can be referred to by id or, where it says so, by slug or name.</li>
            <li><b>Errors.</b> <code>{"error": "what is wrong"}</code> with <code>400</code> (not valid), <code>401</code> (no or wrong token), <code>403</code> (read-only token), <code>404</code> (not in this team), <code>409</code> (name taken), <code>429</code> (too many requests).</li>
            <li><b>Limits.</b> ${rate > 0 ? html`${rate} requests a minute per token (<code>API_RATE_PER_MIN</code>); wrong tokens are limited per address.` : 'No request limit is set.'}</li>
            <li><b>Audit.</b> Every change made with a token is recorded in the <a href="/audit">audit log</a> with the token’s name, what it looked like before and after, and the address it came from.</li>
            <li><b>Tools.</b> Import the <a href="/api/v1/openapi.json">OpenAPI document</a> into Postman, Insomnia or a code generator. The <code>vantageprobe</code> CLI and the Terraform provider use this API (see <em>Automation</em> in the docs).</li>
          </ul></div>
        ${TAGS.map((t) => html`<div class="apitag" id="tag-${t.id}"><h2>${t.name}</h2><p class="mut">${t.desc}</p>${ENDPOINTS.filter((e) => e.tag === t.id).map((e) => endpoint(base, e))}</div>`)}
        <div class="card" id="other"><h2>Other endpoints</h2><table class="apit"><tbody>
          <tr><td class="mono nw">GET /healthz</td><td>Liveness: the process answers, and whether row-level security is active. No sign-in.</td></tr>
          <tr><td class="mono nw">GET /readyz</td><td>Readiness: the database answers. No sign-in. Use it for load balancer checks.</td></tr>
          <tr><td class="mono nw">GET /api/v1/openapi.json</td><td>The OpenAPI document for this reference. No sign-in.</td></tr>
          <tr><td class="mono nw">/scim/v2/…</td><td>SCIM 2.0 provisioning for identity providers, with its own token. See <em>SCIM</em> in the Authentication guide.</td></tr>
          <tr><td class="mono nw">/api/v1/agent/…, /api/v1/endpoint/…</td><td>The protocols agents and endpoint agents speak. They are internal and may change between versions; use the agent binaries rather than calling them.</td></tr>
        </tbody></table></div>
      </div></div>
    <script src="/assets/apidocs.js" defer></script>`,
  );
}

export function registerApiDocs(
  ui: FastifyInstance,
  cfg: Config,
  page: (reply: FastifyReply, body: string) => FastifyReply,
): void {
  ui.get('/api-docs', async (req, reply) =>
    page(reply, apiDocsPage(baseUrlFor(cfg, req), req.user!, cfg.apiRatePerMin)),
  );
}
