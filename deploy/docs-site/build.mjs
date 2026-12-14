#!/usr/bin/env node
// Builds the documentation (../../docs/*.md and the README as the home page) into a static site with a sidebar, a search box and light and dark themes.
//
//   cd deploy/docs-site && npm install && node build.mjs --out ../../site
//
// Nothing is fetched at run time except, on a page that has a diagram, the Mermaid script that draws it. The search is a small index built here
// (title, headings and text of every page) and queried in the browser: no service, no tracking.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { marked } from 'marked';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const out = path.resolve(arg('out', path.join(root, 'site')));
const base = arg('base', '');   // a prefix for a site served from a sub-path, e.g. /vantageprobe

// The order of the sidebar: what a new reader needs first, then reference, then operating it.
const ORDER = [
  ['index', 'Overview'], ['getting-started', 'Getting started'], ['checks', 'Checks'], ['real-users', 'Real users'], ['agents', 'Agents and endpoints'], ['vantage-points', 'Vantage points and the map'], ['agent-to-agent', 'Agent to agent'], ['alerting', 'Alerting, SLOs and reporting'],
  ['automation', 'Automation'], ['integrations', 'Integrations'], ['authentication', 'Authentication and teams'], ['audit', 'Audit log'],
  ['configuration', 'Configuration'], ['operations', 'Operations'], ['enterprise', 'Deploying to a fleet'], ['security', 'Security'], ['scaling', 'Scaling and sizing'], ['kubernetes', 'Kubernetes'], ['architecture', 'Architecture'], ['troubleshooting', 'Troubleshooting'], ['development', 'Development'],
];
const slugOf = (f) => f.replace(/\.md$/, '');
const pages = [];
const readPage = (file, slug) => {
  let md = fs.readFileSync(file, 'utf8');
  const h1 = /^#\s+(.+)$/m.exec(md);
  pages.push({ slug, md, title: h1 ? h1[1].trim() : slug });
};
readPage(path.join(root, 'README.md'), 'index');
for (const f of fs.readdirSync(path.join(root, 'docs')).filter((x) => x.endsWith('.md')).sort()) readPage(path.join(root, 'docs', f), slugOf(f));
pages.sort((a, b) => { const ia = ORDER.findIndex(([s]) => s === a.slug), ib = ORDER.findIndex(([s]) => s === b.slug); return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.slug.localeCompare(b.slug); });
const label = (p) => (ORDER.find(([s]) => s === p.slug) || [])[1] || p.title;
const known = new Set(pages.map((p) => p.slug));

// Links between pages: docs/x.md -> x.html, docs/x.md#a -> x.html#a, README links into docs/ likewise. Links to other files in the repository
// (a folder, a workflow, another README) go to the source on GitHub, since the site holds only the documentation.
const REPO = 'https://github.com/VantageProbe/vantageprobe';
const fixLinks = (html, slug) => html.replace(/href="([^"#]*?)(?:#([^"]*))?"/g, (m, href, hash) => {
  if (/^(https?:|mailto:|\/|$)/.test(href)) return m;
  const m2 = /^(?:\.\/)?(?:docs\/)?([\w-]+)\.md$/.exec(href);
  if (m2 && known.has(m2[1])) return `href="${base}/${m2[1]}.html${hash ? '#' + hash : ''}"`;
  const repoPath = path.posix.normalize(slug === 'index' ? href : `docs/${href}`);
  if (repoPath.startsWith('..')) return m;
  return `href="${REPO}/${path.posix.extname(repoPath) ? 'blob' : 'tree'}/main/${repoPath.replace(/\/$/, '')}${hash ? '#' + hash : ''}"`;
});
const fixImages = (html) => html.replace(/src="(?:\.\/)?(?:docs\/)?img\//g, `src="${base}/img/`);

const stripTags = (h) => h.replace(/<pre[\s\S]*?<\/pre>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim();
const renderer = new marked.Renderer();
const headings = [];
renderer.heading = (text, level, rawText) => {
  const id = rawText.toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-');
  headings.push({ level, id, text: rawText });
  return `<h${level} id="${id}"><a class="anchor" href="#${id}" aria-label="Link to this section">#</a>${text}</h${level}>\n`;
};
renderer.code = (code, lang) => {
  if (lang === 'mermaid') return `<pre class="mermaid">${code.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre>\n`;
  return `<pre><code${lang ? ` class="language-${lang}"` : ''}>${code.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code></pre>\n`;
};
marked.use({ renderer, gfm: true });

const CSS = fs.readFileSync(path.join(here, 'site.css'), 'utf8');
const JS = fs.readFileSync(path.join(here, 'site.js'), 'utf8');
const nav = (cur) => pages.map((p) => `<a href="${base}/${p.slug}.html"${p.slug === cur ? ' aria-current="page"' : ''}>${label(p)}</a>`).join('');
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const index = [];
for (const p of pages) {
  headings.length = 0;
  let html = marked.parse(p.md);
  html = fixImages(fixLinks(html, p.slug));
  const toc = headings.filter((h) => h.level === 2).map((h) => `<a href="#${h.id}">${esc(h.text)}</a>`).join('');
  const hasDiagram = html.includes('class="mermaid"');
  index.push({ slug: p.slug, title: label(p), sections: headings.filter((h) => h.level <= 3).map((h) => ({ id: h.id, text: h.text })), text: stripTags(html).slice(0, 20000) });
  fs.writeFileSync(path.join(out, `${p.slug}.html`), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><title>${esc(label(p))} · VantageProbe documentation</title>
<link rel="icon" href="${base}/img/favicon.svg" type="image/svg+xml"><style>${CSS}</style></head><body>
<header><button class="menu" aria-label="Menu" aria-expanded="false">Menu</button><a class="brand" href="${base}/index.html">VantageProbe <span>documentation</span></a>
<div class="search"><input id="q" type="search" placeholder="Search the documentation" aria-label="Search the documentation" autocomplete="off"><div id="hits" role="listbox" hidden></div></div></header>
<div class="layout"><nav id="nav" aria-label="Documentation">${nav(p.slug)}</nav>
<main><article>${html}</article><footer class="foot">VantageProbe is licensed under the Apache License 2.0. <a href="https://github.com/VantageProbe/vantageprobe">Source</a></footer></main>
<aside aria-label="On this page"><b>On this page</b>${toc}</aside></div>
<script>window.__base=${JSON.stringify(base)};</script><script>${JS}</script>
${hasDiagram ? `<script type="module">import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@10.9.1/dist/mermaid.esm.min.mjs';mermaid.initialize({startOnLoad:true,theme:matchMedia('(prefers-color-scheme:dark)').matches?'dark':'default'});</script>` : ''}
</body></html>`);
}
fs.writeFileSync(path.join(out, 'search-index.json'), JSON.stringify(index));
fs.cpSync(path.join(root, 'docs', 'img'), path.join(out, 'img'), { recursive: true });
for (const f of ['favicon.svg']) { const src = path.join(root, 'controlplane', 'public', f); if (fs.existsSync(src)) fs.copyFileSync(src, path.join(out, 'img', f)); }
fs.writeFileSync(path.join(out, '.nojekyll'), '');
console.log(`built ${pages.length} pages and a search index into ${out}`);

// --check: every link between pages, every anchor and every image must resolve, so a renamed heading or a moved file fails the build.
if (process.argv.includes('--check')) {
  const bad = [];
  for (const f of fs.readdirSync(out).filter((x) => x.endsWith('.html'))) {
    const html = fs.readFileSync(path.join(out, f), 'utf8').replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '');
    for (const m of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      const h = m[1]; if (/^(https?:|mailto:|data:)/.test(h)) continue;
      const [file, hash] = h.replace(base, '').split('#'); const target = file ? path.join(out, file.replace(/^\//, '')) : path.join(out, f);
      if (file && !fs.existsSync(target)) { bad.push(`${f}: ${h} does not exist`); continue; }
      if (hash && target.endsWith('.html') && !fs.readFileSync(target, 'utf8').includes(`id="${hash}"`)) bad.push(`${f}: ${h} has no such section`);
    }
  }
  if (bad.length) { console.error(`${bad.length} broken link${bad.length === 1 ? '' : 's'}:\n  ` + bad.join('\n  ')); process.exit(1); }
  console.log('all links resolve');
}
