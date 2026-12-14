import type { Readable } from 'node:stream';

/** A stream (or buffer) read to the end, as text. For small files only: the trace viewer's page is a few hundred bytes. */
export async function readAll(body: unknown): Promise<string> {
  if (typeof body === 'string') return body;
  if (Buffer.isBuffer(body)) return body.toString('utf8');
  const parts: Buffer[] = [];
  for await (const c of body as Readable) parts.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(parts).toString('utf8');
}

/**
 * The Playwright trace viewer runs on a service worker, and browsers give a page one only over HTTPS or on localhost. Opened from a server
 * reached over plain HTTP it shows nothing, its address carrying the trace's own address. This script, run before the viewer, puts in its place
 * what to do: the trace to download, and two ways to open it (Playwright's own viewer site, which reads the file in the browser and uploads
 * nothing, or `npx playwright show-trace`), and the lasting fix, serving VantageProbe over HTTPS.
 */
const FALLBACK = `<script>(function () {
  if (window.isSecureContext && 'serviceWorker' in navigator) return;
  var q = new URLSearchParams(location.search).get('trace') || '';
  var zip = '';
  try {
    var u = new URL(q, location.href);
    if (u.origin === location.origin && u.pathname.indexOf('/artifacts/') === 0) zip = u.pathname;
  } catch (e) {}
  function show() {
    var root = document.getElementById('root');
    if (root) root.style.display = 'none';
    var d = document.createElement('div');
    d.setAttribute('role', 'alert');
    d.style.cssText = 'max-width:640px;margin:48px auto;padding:0 20px;font:15px/1.55 system-ui,sans-serif;color:#1f2328';
    var h = document.createElement('h1');
    h.style.cssText = 'font-size:20px;margin:0 0 12px';
    h.textContent = 'The trace viewer needs HTTPS';
    var p = document.createElement('p');
    p.textContent = 'Your browser runs the Playwright trace viewer only on a page served over HTTPS (or from localhost), and this server was reached over plain HTTP, so the viewer cannot start. The trace itself is here:';
    d.appendChild(h); d.appendChild(p);
    if (zip) {
      var a = document.createElement('a');
      a.href = zip; a.download = 'trace.zip'; a.textContent = 'Download the trace (trace.zip)';
      a.style.cssText = 'display:inline-block;margin:4px 0 14px;padding:8px 14px;border-radius:8px;background:#0969da;color:#fff;text-decoration:none;font-weight:600';
      d.appendChild(a);
    }
    var ol = document.createElement('ol');
    ol.style.cssText = 'padding-left:20px';
    [
      'Open https://trace.playwright.dev and drop the file on it. It reads the trace in your browser; nothing is uploaded.',
      'Or, where Node is installed: npx playwright show-trace trace.zip',
      'To open traces here with one click, serve VantageProbe over HTTPS (see Getting started in the documentation).'
    ].forEach(function (t) { var li = document.createElement('li'); li.textContent = t; ol.appendChild(li); });
    d.appendChild(ol);
    var back = document.createElement('a');
    back.href = 'javascript:history.back()'; back.textContent = 'Back to the report';
    d.appendChild(back);
    document.body.appendChild(d);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', show); else show();
})();</script>`;

/** The trace viewer's page with the fallback in front of its own scripts. */
export function withTraceFallback(page: string): string {
  const i = page.search(/<script/i);
  return i < 0
    ? page.replace(/<\/head>/i, `${FALLBACK}</head>`)
    : page.slice(0, i) + FALLBACK + page.slice(i);
}
