import type { User } from './auth';
import { can } from './permissions';
import { html, layout, icon, esc, raw } from './views';
import { libraryHead } from './pages.kit';
import { hasUses, type CheckUses } from './checkuses';
import { usesRow } from './pages.uses';
import type { CheckRow } from './dbtypes';
import { filesOfTest, RUNTIME_FILES, type Change, type LogEntry } from './testrepo';
import { stepChanges } from './stepsdiff';

const admin = (u: User) => can(u, 'tests.edit');

export interface TestsView {
  /** The variables and secrets the open test names. */
  uses?: CheckUses | null;
  files: { path: string; spec: boolean }[];
  dirty: Record<string, string>;
  sel: string | null;
  content: string;
  /** The deploys that touched the open test. */
  log: LogEntry[];
  head: string;
  checks: Pick<CheckRow, 'id' | 'name' | 'target' | 'interval_seconds' | 'enabled'>[]; // checks that run the selected spec
  /** Every draft waiting to be deployed, not only the open file's. */
  changes: Change[];
  remote: string;
  flash?: string;
  ok?: string;
}

const EDITOR_JS = `
const ta=document.getElementById('code');
if(ta){
  const gut=document.getElementById('gut');
  const sync=()=>{const n=ta.value.split('\\n').length;let s='';for(let i=1;i<=n;i++)s+=i+'\\n';gut.textContent=s;gut.scrollTop=ta.scrollTop;};
  ta.addEventListener('input',sync);ta.addEventListener('scroll',()=>{gut.scrollTop=ta.scrollTop;});sync();
  ta.addEventListener('keydown',e=>{
    if(e.key==='Tab'){e.preventDefault();const a=ta.selectionStart,b=ta.selectionEnd;ta.setRangeText('  ',a,b,'end');sync();}
    if((e.metaKey||e.ctrlKey)&&e.key==='s'){e.preventDefault();document.getElementById('savebtn').click();}
  });
  let dirty=false;ta.addEventListener('input',()=>{dirty=true;document.getElementById('unsaved').hidden=false;});
  document.querySelectorAll('form').forEach(f=>f.addEventListener('submit',()=>{dirty=false;}));
  window.addEventListener('beforeunload',e=>{if(dirty){e.preventDefault();e.returnValue='';}});
}`;

const diffLines = (d: string) =>
  html`<pre class="diff">${d.split('\n').map((l) => html`<span class="${l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : l.startsWith('@@') ? 'hunk' : ''}">${l}</span>`)}</pre>`;

/** A test by its name: the file without the folder or the ending. */
const testName = (rel: string) =>
  (rel.split('/').pop() ?? rel)
    .replace(/\.(steps\.json|spec\.(ts|js))$/, '')
    .replace(/\.(ts|js|json|md)$/, '');
const deleteText = (rel: string, existing: string[]) => {
  const files = filesOfTest(rel, existing);
  return `${files.join(' and ')} ${files.length === 1 ? 'is' : 'are'} removed. This is a draft until you deploy it; Discard brings ${files.length === 1 ? 'it' : 'them'} back.`;
};

/** One entry of the file list: a test (its spec and steps together, as one folder) or a file that stands alone. */
export interface TestGroup {
  name: string;
  files: { path: string; spec: boolean }[];
  support: boolean;
}

/** The files grouped the way a person thinks of them: each test is a folder holding its spec and its steps, and the files that make tests run sit apart. */
export function groupFiles(files: { path: string; spec: boolean }[]): TestGroup[] {
  const key = (p: string) => /^(.*)\.(?:steps\.json|spec\.(?:ts|js))$/.exec(p)?.[1];
  const groups = new Map<string, TestGroup>();
  const out: TestGroup[] = [];
  for (const f of files) {
    const k = key(f.path);
    const support = RUNTIME_FILES.has(f.path.split('/').pop() ?? '');
    const id = k ?? (support ? '\0support' : f.path);
    let g = groups.get(id);
    if (!g) {
      g = {
        name: support ? 'Support files' : k !== undefined ? testName(f.path) : f.path,
        files: [],
        support,
      };
      groups.set(id, g);
      out.push(g);
    }
    g.files.push(f);
  }
  return out.sort(
    (a, b) =>
      Number(a.support) - Number(b.support) ||
      a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
}

const STATUS: Record<string, string> = { new: 'New', modified: 'Changed', deleted: 'Deleted' };
const KIND: Record<string, string> = { added: '+', removed: '−', changed: '~' };

/** What is waiting to be deployed, file by file. A no-code test says which steps were added, removed or changed; its generated code is there to open, not to read first. */
function changesView(all: Change[], head: string) {
  const shown = all.filter((c) => !RUNTIME_FILES.has(c.file.split('/').pop() ?? ''));
  const hidden = all.length - shown.length;
  if (!shown.length && !hidden)
    return html`<div class="empty"><b>Nothing waiting</b>Every test matches the version agents run (${head}).</div>`;
  const generated = new Map(
    shown
      .filter(
        (c) =>
          /\.spec\.(ts|js)$/.test(c.file) &&
          shown.some((o) => o.file === c.file.replace(/\.spec\.(ts|js)$/, '.steps.json')),
      )
      .map((c) => [c.file.replace(/\.spec\.(ts|js)$/, '.steps.json'), c]),
  );
  const generatedFiles = new Set([...generated.values()].map((c) => c.file));
  return html`${shown
    .filter((c) => !generatedFiles.has(c.file))
    .map((c) => {
      const steps = /\.steps\.json$/.test(c.file) ? stepChanges(c.before, c.after) : null;
      const code = generated.get(c.file);
      return html`<div class="chg"><div class="chgh"><b class="mono">${c.file}</b><span class="chip ${c.status === 'deleted' ? 'bad' : c.status === 'new' ? 'ok' : 'warn'}">${STATUS[c.status] ?? c.status}</span></div>
        ${
          steps
            ? html`<ul class="stepchg">${steps.length ? steps.map((x) => html`<li class="${x.kind}"><span class="sk" aria-hidden="true">${KIND[x.kind]}</span><span class="sn">${x.n}</span><span class="grow">${x.text}${x.what?.length ? html` <span class="mut">(${x.what.join(', ')} changed)</span>` : ''}</span><span class="chip">${x.kind === 'added' ? 'added' : x.kind === 'removed' ? 'removed' : 'changed'}</span></li>`) : html`<li class="mut">Only formatting changed.</li>`}</ul>
              ${code ? html`<details class="gen"><summary>Generated code (${code.file})</summary>${diffLines(code.diff)}</details>` : ''}`
            : diffLines(c.diff)
        }</div>`;
    })}${hidden ? html`<div class="cond" style="padding:10px 16px">${hidden} support file${hidden === 1 ? '' : 's'} VantageProbe keeps up to date will be deployed with these.</div>` : ''}`;
}

export function testsPage(u: User, d: TestsView) {
  const canEdit = admin(u);
  const dirtyCount = Object.keys(d.dirty).length;
  const href = (f: { path: string }) =>
    f.path.endsWith('.steps.json')
      ? `/tests/builder?name=${encodeURIComponent(f.path.replace(/\.steps\.json$/, ''))}`
      : `/tests?file=${encodeURIComponent(f.path)}`;
  const kindOfFile = (p: string) =>
    p.endsWith('.steps.json') ? 'Steps' : /\.spec\./.test(p) ? 'Code' : p.split('/').pop();
  const file = (f: { path: string; spec: boolean }, inFolder = false) =>
    html`<a class="tfile ${inFolder ? 'in' : ''} ${d.sel === f.path ? 'on' : ''}" href="${href(f)}">
      ${icon(f.spec ? 'play' : 'runs', 15)}<span class="grow">${inFolder ? kindOfFile(f.path) : f.path}</span>${d.dirty[f.path] ? html`<span class="chip warn">${d.dirty[f.path]}</span>` : ''}</a>`;
  const group = (g: TestGroup) => {
    if (g.files.length === 1 && !g.support) return file(g.files[0]);
    const open = g.files.some((f) => f.path === d.sel || d.dirty[f.path]) || !g.support;
    const changed = g.files.filter((f) => d.dirty[f.path]).length;
    return html`<details class="tdir" ${open ? raw('open') : ''}><summary>${icon('folder', 15)}<span class="grow">${g.name}</span>${changed ? html`<span class="chip warn">${changed} changed</span>` : html`<span class="mut">${g.files.length} files</span>`}</summary>${g.files.map((f) => file(f, true))}</details>`;
  };
  return layout(
    'Library',
    u,
    '/tests',
    html`
    ${libraryHead(u, '/tests', html`<span class="chip" title="The version of the tests every agent runs">Deployed ${d.head}</span>${canEdit && dirtyCount ? html`<form class="inline" method="post" action="/tests/discard"><button class="sm dng" data-confirm-title="Discard changes?" data-confirm-ok="Discard" data-confirm="Throw away ${dirtyCount} unsaved change${dirtyCount === 1 ? '' : 's'} to the tests? Deployed tests are not touched.">Discard ${dirtyCount} change${dirtyCount === 1 ? '' : 's'}</button></form>` : ''}`)}
    <p class="mut libintro">Playwright code that your browser checks run. Deploying commits it, and every agent picks it up within a minute. How the browser runs it is under <a href="/tests/defaults">Browser defaults</a>; values it reads are under <a href="/variables">Variables</a> and <a href="/secrets">Secrets</a>.</p>
    ${d.flash ? html`<div class="err">${d.flash}</div>` : ''}${d.ok ? html`<div class="banner ok"><b>${d.ok}</b></div>` : ''}
    <div class="tgrid">
      <aside class="card tside">
        <div class="thead"><b>Files</b></div>
        ${d.files.length ? groupFiles(d.files).map(group) : html`<div class="empty"><b>No tests yet</b>Create your first one below.</div>`}
        ${canEdit ? html`<a class="btn sm" href="/tests/builder" style="margin:8px 12px">+ No-code test</a>` : ''}
        ${
          canEdit
            ? html`<form method="post" action="/tests/new" class="tnew">
          <input type="text" name="path" required placeholder="login.spec.ts" pattern="[A-Za-z0-9_\\-./]+\\.(ts|js)">
          <button class="sm">Add file</button></form>`
            : ''
        }
      </aside>
      <section class="tmain">
        ${
          d.sel === null
            ? html`<div class="card"><div class="empty"><b>Pick a file</b>Choose a spec on the left, or add one to start a new test.</div></div>`
            : html`
        <form method="post" action="/tests/save" class="card tedit">
          <input type="hidden" name="path" value="${d.sel}">
          <div class="thead"><b class="mono">${d.sel}</b><span class="chip warn" id="unsaved" hidden>unsaved</span><span class="grow"></span>
            ${
              canEdit
                ? html`<button class="sm" id="savebtn" name="do" value="save">Save draft</button>
            <input type="text" name="message" placeholder="What changed?" class="tmsg" maxlength="120">
            <button class="sm pri" name="do" value="deploy">Deploy to agents</button>
            ${
              d.sel && !RUNTIME_FILES.has(d.sel.split('/').pop() ?? '')
                ? html`<button class="sm dng" formaction="/tests/delete" formnovalidate title="Remove this test from the drafts"
                data-confirm-title="Delete ${testName(d.sel)}?" data-confirm="${deleteText(
                  d.sel,
                  d.files.map((f) => f.path),
                )}" data-confirm-ok="Delete">Delete</button>`
                : ''
            }`
                : ''
            }</div>
          <div class="ed"><pre id="gut" aria-hidden="true"></pre><textarea id="code" name="content" spellcheck="false" ${canEdit ? '' : 'readonly'}>${d.content}</textarea></div>
        </form>
        ${hasUses(d.uses) ? html`<div><h2>This test uses</h2><div class="card">${usesRow(d.uses)}</div></div>` : ''}
        <div><h2>Checks using this file</h2><div class="card">${
          d.checks.length
            ? d.checks.map(
                (
                  c,
                ) => html`<div class="rule"><div class="grow"><a href="/checks/${c.id}"><b>${c.name}</b></a><div class="cond">${c.target} · every ${c.interval_seconds}s · ${c.enabled ? 'enabled' : 'paused'}</div></div>
            ${canEdit ? html`<form class="inline" method="post" action="/checks/${c.id}/run-now"><button class="sm">Run now</button></form>` : ''}</div>`,
              )
            : html`<div class="empty"><b>No check runs this file</b>Create a browser check and enter <span class="mono">${d.sel}</span> as its spec.</div>`
        }</div>
            <p class="muted" style="margin-top:8px">Run now uses the deployed version. Deploy first to try your edits.</p></div>`
        }
        <h2>Waiting to deploy${dirtyCount ? html` <span class="chip warn">${dirtyCount}</span>` : ''}</h2>
        <div class="card" style="padding:0">${changesView(d.changes, d.head)}</div>
        ${
          d.sel
            ? html`<h2>History of ${testName(d.sel)}</h2>
        <div class="card">${
          d.log.length
            ? d.log.map((l, i) => {
                const removed = l.files.length > 0 && l.files.every((f) => f.change === 'D');
                const rollback = i > 0 && !removed;
                return html`<div class="rule"><span class="mono" title="${l.at}">${l.commit}</span><div class="grow"><b>${l.message}</b><div class="cond"><span title="${l.at}">${l.ago}</span> · ${l.author}${l.files.length ? html` · ${l.files.map((f, k) => html`${k ? ', ' : ''}<span class="mono">${f.file}</span> <span class="mut">${f.change === 'A' ? '(added)' : f.change === 'D' ? '(deleted)' : '(changed)'}</span>`)}` : ''}</div></div>
          ${i === 0 ? html`<span class="chip">current</span>` : canEdit && rollback ? html`<form class="inline" method="post" action="/tests/rollback" data-confirm-title="Roll back ${testName(d.sel as string)}?" data-confirm="It goes back to how it was ${l.ago}: ${l.message}. Only this test changes, and it is a new version, so you can go forward again." data-confirm-ok="Roll back" data-confirm-tone="plain"><input type="hidden" name="commit" value="${l.commit}"><input type="hidden" name="path" value="${d.sel}"><button class="sm">Roll back to this</button></form>` : ''}</div>`;
              })
            : html`<div class="empty"><b>Not deployed yet</b>Its history starts when you deploy it.</div>`
        }
          ${d.remote ? html`<div class="cond" style="padding:10px 16px">Deploys are also pushed to ${esc(d.remote.replace(/\/\/[^@/]*@/, '//'))}.</div>` : ''}</div>`
            : ''
        }
      </section>
    </div>
    <style>
      .tgrid{display:grid;grid-template-columns:260px 1fr;gap:18px;align-items:start}
      .tgrid>*{min-width:0}
      @media(max-width:1000px){.tgrid{grid-template-columns:1fr}}
      .tside .thead,.tedit .thead{display:flex;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid var(--line)}
      .tfile{display:flex;align-items:center;gap:8px;padding:9px 16px;color:var(--text);text-decoration:none;font-size:13.5px;border-left:3px solid transparent}
      .tfile:hover{background:var(--hover,rgba(127,127,127,.08))}.tfile.on{background:var(--hover,rgba(127,127,127,.1));border-left-color:var(--brand,#f5b700);font-weight:600}
      .tdir>summary{display:flex;align-items:center;gap:8px;padding:9px 16px;cursor:pointer;font-size:13.5px;font-weight:600;list-style:none}.tdir>summary::-webkit-details-marker{display:none}
      .tdir>summary:hover{background:var(--hover,rgba(127,127,127,.08))}.tfile.in{padding-left:38px;font-weight:400}.tfile.in.on{font-weight:600}
      .tnew{display:flex;gap:6px;padding:12px 16px;border-top:1px solid var(--line)}.tnew input{flex:1;min-width:0}
      .ed{display:flex;height:480px;background:var(--panel)}
      [hidden]{display:none!important}
      #gut{background:transparent!important;border-radius:0!important;margin:0;padding:12px 8px 12px 14px;text-align:right;color:var(--mut);font:12.5px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;overflow:hidden;user-select:none;border-right:1px solid var(--line);min-width:44px}
      #code{flex:1;border:0;outline:0;resize:none;padding:12px 14px;font:12.5px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;background:transparent;color:var(--text);white-space:pre;overflow:auto;tab-size:2}
      .tedit .thead{flex-wrap:wrap}.tedit .thead b{white-space:nowrap}.tedit .thead button{white-space:nowrap}.tmsg{flex:1;min-width:140px;max-width:260px}.acts{display:flex;gap:10px;align-items:center}
      .diff{margin:0;padding:12px 16px;font:12px/1.5 ui-monospace,Menlo,monospace;overflow:auto;max-height:300px}
      .diff .add{color:#15803d;background:rgba(34,197,94,.1);display:block}.diff .del{color:#b91c1c;background:rgba(239,68,68,.1);display:block}.diff .hunk{color:var(--mut);display:block}
      .diff span{display:block;white-space:pre}
      .chg{border-top:1px solid var(--line)}.chg:first-child{border-top:0}.chgh{display:flex;align-items:center;gap:10px;padding:12px 16px 6px}
      .stepchg{list-style:none;margin:0;padding:0 16px 12px}.stepchg li{display:flex;align-items:center;gap:10px;padding:5px 8px;border-radius:6px;font-size:13.5px}
      .stepchg li.added{background:rgba(34,197,94,.1)}.stepchg li.removed{background:rgba(239,68,68,.1)}.stepchg li.changed{background:rgba(245,183,0,.12)}
      .stepchg .sk{width:14px;text-align:center;font-weight:700}.stepchg .sn{min-width:22px;color:var(--mut);font-variant-numeric:tabular-nums}
      .gen{padding:0 16px 12px}.gen summary{cursor:pointer;color:var(--ink2);font-size:13px;margin-bottom:6px}
    </style>
    <script>${raw(EDITOR_JS)}</script>`,
  );
}
