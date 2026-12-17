import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { User } from './auth';
import { can } from './permissions';
import type { Config } from './config';
import { getRepo, orgTestsDir, RepoError, type TestRepo } from './testrepo';
import { extensionDownload } from './downloads';
import { browserAgents } from './recording';
import type { Db } from './db';
import { html, layout, raw, type Input, type Json } from './views';

/**
 * The no-code editor. A test is a list of steps (an action, one or more ways to find its target, a
 * value). Saving writes
 * <name>.steps.json (what the editor reloads) and <name>.spec.ts (what agents run), both into the
 * team's tests working tree as a
 * draft; deploying is the usual commit. The runtime that interprets steps, with fallback locators,
 * is tests/vantageprobe-steps.ts.
 */
export const ACTIONS = [
  'goto',
  'click',
  'dblclick',
  'hover',
  'fill',
  'press',
  'select',
  'check',
  'uncheck',
  'upload',
  'dragTo',
  'dismissIfPresent',
  'capture',
  'totp',
  'messageCode',
  'scroll',
  'request',
  'include',
  'assertText',
  'assertVisible',
  'assertHidden',
  'assertEnabled',
  'assertDisabled',
  'assertValue',
  'assertChecked',
  'assertUnchecked',
  'assertSelected',
  'assertPopulated',
  'assertLoaded',
  'assertUrl',
  'assertRequest',
  'assertDownload',
  'assertScript',
  'waitText',
  'waitVisible',
  'waitHidden',
  'waitEnabled',
  'waitUrl',
  'waitMs',
  'screenshot',
] as const;
export type Action = (typeof ACTIONS)[number];
export interface Step {
  action: Action;
  name?: string;
  /** For a check or an assertion, the element whose state is read. */
  targets?: string[];
  value?: string;
  /** Tick and untick: the control to click when the element read is hidden behind a custom one. */
  via?: string[];
  /** Drag and drop: where to drop. */
  to?: string[];
  /** Seconds this step may take. For Dismiss if present, how long to wait for the dialog. */
  timeout?: number;
  retries?: number;
  optional?: boolean;
  shot?: boolean;
  /** Steps in a row with the same group name are timed together as well as one by one. */
  group?: string;
}

const TARGET_ACTIONS = [
  'click',
  'dblclick',
  'hover',
  'fill',
  'select',
  'check',
  'uncheck',
  'upload',
  'dragTo',
  'capture',
  'totp',
  'messageCode',
  'assertText',
  'assertVisible',
  'assertHidden',
  'assertEnabled',
  'assertDisabled',
  'assertValue',
  'assertChecked',
  'assertUnchecked',
  'assertSelected',
  'assertPopulated',
  'assertLoaded',
  'waitVisible',
  'waitHidden',
  'waitEnabled',
];
const NEEDS_TARGET: Record<string, 'yes' | 'optional' | 'no'> = {
  ...Object.fromEntries(TARGET_ACTIONS.map((a) => [a, 'yes'])),
  press: 'optional',
  screenshot: 'optional',
  scroll: 'optional',
  dismissIfPresent: 'yes',
};
const NEEDS_VALUE: Record<string, boolean> = Object.fromEntries(
  [
    'goto',
    'fill',
    'press',
    'select',
    'upload',
    'capture',
    'totp',
    'messageCode',
    'request',
    'include',
    'assertRequest',
    'assertScript',
    'assertText',
    'assertValue',
    'assertSelected',
    'assertUrl',
    'waitText',
    'waitUrl',
    'waitMs',
  ].map((a) => [a, true]),
);
const CANDIDATE = /^(role|text|label|placeholder|testid|css|xpath)=[\s\S]+$|^[^=\s][\s\S]*$/;
export const LABEL: Record<Action, string> = {
  goto: 'Go to page',
  click: 'Click',
  dblclick: 'Double-click',
  hover: 'Hover',
  fill: 'Type into field',
  press: 'Press key',
  select: 'Choose option',
  check: 'Tick box',
  uncheck: 'Untick box',
  upload: 'Upload file',
  dragTo: 'Drag and drop',
  dismissIfPresent: 'Dismiss if present',
  capture: 'Read value into a variable',
  totp: 'Type a one-time code (2FA)',
  messageCode: 'Type a code from a text or email',
  scroll: 'Scroll',
  request: 'Call an API',
  include: 'Run another test (shared steps)',
  assertRequest: 'Check a network request',
  assertDownload: 'Check a file downloaded',
  assertScript: 'Check with JavaScript',
  assertText: 'Check text',
  assertVisible: 'Check visible',
  assertHidden: 'Check hidden',
  assertEnabled: 'Check enabled',
  assertDisabled: 'Check disabled',
  assertValue: 'Check field value',
  assertChecked: 'Check ticked',
  assertUnchecked: 'Check not ticked',
  assertSelected: 'Check selected option',
  assertPopulated: 'Check table or list has data',
  assertLoaded: 'Check a value has loaded',
  assertUrl: 'Check address',
  waitText: 'Wait for text',
  waitVisible: 'Wait until visible',
  waitHidden: 'Wait until hidden',
  waitEnabled: 'Wait until enabled',
  waitUrl: 'Wait for address',
  waitMs: 'Wait a fixed time (ms)',
  screenshot: 'Take screenshot',
};
/** The actions in the order and groups the list shows them. */
const GROUPS: [string, Action[]][] = [
  [
    'Do',
    [
      'goto',
      'click',
      'dblclick',
      'hover',
      'fill',
      'press',
      'select',
      'check',
      'uncheck',
      'upload',
      'dragTo',
      'dismissIfPresent',
      'capture',
      'totp',
      'messageCode',
      'scroll',
      'request',
      'include',
    ],
  ],
  [
    'Check',
    [
      'assertText',
      'assertVisible',
      'assertHidden',
      'assertEnabled',
      'assertDisabled',
      'assertValue',
      'assertChecked',
      'assertUnchecked',
      'assertSelected',
      'assertPopulated',
      'assertLoaded',
      'assertUrl',
      'assertRequest',
      'assertDownload',
      'assertScript',
    ],
  ],
  ['Wait for', ['waitText', 'waitVisible', 'waitHidden', 'waitEnabled', 'waitUrl', 'waitMs']],
  ['Evidence', ['screenshot']],
];

export class BuilderError extends Error {}

const NO_TARGETS = new Set([
  'goto',
  'waitText',
  'waitUrl',
  'assertUrl',
  'waitMs',
  'request',
  'include',
  'assertRequest',
  'assertDownload',
  'assertScript',
]);
/** Steps whose value is optional: shown in the editor, never required. */
const OPTIONAL_VALUE = new Set([
  'screenshot',
  'assertPopulated',
  'assertLoaded',
  'scroll',
  'assertDownload',
]);
/** Steps whose value can take several lines (the editor shows a bigger box). */
const MULTILINE_VALUE = new Set(['select', 'request', 'assertScript']);
const WITH_VIA = new Set(['check', 'uncheck']);

/** A list of candidates from a step: trimmed, at most six, each a way the runner understands. */
function candidates(raw: unknown, n: number, what: string): string[] {
  const out = (Array.isArray(raw) ? raw : [])
    .map((t: unknown) => String(t ?? '').trim())
    .filter(Boolean)
    .slice(0, 6) as string[];
  for (const t of out) {
    if (!CANDIDATE.test(t) || t.length > 300)
      throw new BuilderError(`Step ${n}: "${t.slice(0, 40)}" is not a valid ${what}.`);
  }
  return out;
}

export function validateSteps(raw: unknown): Step[] {
  if (!Array.isArray(raw)) throw new BuilderError('Steps must be a list.');
  if (!raw.length) throw new BuilderError('Add at least one step.');
  if (raw.length > 200) throw new BuilderError('A test can have up to 200 steps.');
  return raw.map((s, i): Step => {
    const n = i + 1;
    if (!s || typeof s !== 'object') throw new BuilderError(`Step ${n} is not valid.`);
    const j = s as Json;
    const action = j.action as Action;
    if (!ACTIONS.includes(action)) throw new BuilderError(`Step ${n}: unknown action.`);
    const targets = candidates(j.targets, n, 'target');
    const via = WITH_VIA.has(action) ? candidates(j.via, n, 'target') : [];
    const to = action === 'dragTo' ? candidates(j.to, n, 'target') : [];
    const value =
      j.value === undefined || j.value === null || j.value === ''
        ? undefined
        : String(j.value as string).slice(0, 2000);
    if (NEEDS_TARGET[action] === 'yes' && !targets.length)
      throw new BuilderError(`Step ${n} (${LABEL[action]}) needs something to find: add a target.`);
    if (action === 'dragTo' && !to.length)
      throw new BuilderError(
        `Step ${n} (${LABEL[action]}) needs a place to drop it: add a drop target.`,
      );
    if (NEEDS_VALUE[action] && value === undefined)
      throw new BuilderError(`Step ${n} (${LABEL[action]}) needs a value.`);
    if (action === 'waitMs' && !(Number(value) >= 0))
      throw new BuilderError(`Step ${n}: wait time must be a number of milliseconds.`);
    if (action === 'assertPopulated' && value !== undefined && !/^[1-9][0-9]{0,5}$/.test(value))
      throw new BuilderError(
        `Step ${n}: the fewest rows with data is a whole number of 1 or more, or leave it empty.`,
      );
    if (
      action === 'screenshot' &&
      value !== undefined &&
      !(Number(value) >= 0 && Number(value) <= 60000)
    )
      throw new BuilderError(
        `Step ${n}: the extra wait before a screenshot is a number of milliseconds up to 60000, or leave it empty.`,
      );
    if (action === 'capture' && !/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(value ?? ''))
      throw new BuilderError(
        `Step ${n}: the name of a captured value is letters, digits and underscores, starting with a letter. Use it as {{capture.NAME}} in later steps.`,
      );
    if (
      action === 'totp' &&
      !/^\{\{\s*(secret|var)\.[A-Za-z][A-Za-z0-9_]*\s*\}\}$/.test(value ?? '')
    )
      throw new BuilderError(
        `Step ${n}: keep the authenticator key in a secret and give its name, such as {{secret.MFA_KEY}}; the step types the code it makes at that moment.`,
      );
    if (action === 'messageCode') {
      const m = /^\s*([a-z0-9][a-z0-9-]{0,39})(?:\s+\/(.+)\/([a-z]*))?\s*$/.exec(value ?? '');
      if (!m)
        throw new BuilderError(
          `Step ${n}: give the name of a message inbox (Library › Connections), optionally followed by a pattern between slashes for the code: sms-login /code: (\\d+)/`,
        );
      if (m[2]) {
        try {
          new RegExp(m[2], m[3]);
        } catch {
          throw new BuilderError(
            `Step ${n}: the pattern /${m[2]}/ is not a valid regular expression.`,
          );
        }
      }
    }
    if (
      action === 'scroll' &&
      value !== undefined &&
      !/^(top|bottom|-?[0-9]{1,6})$/i.test(value.trim())
    )
      throw new BuilderError(
        `Step ${n}: scroll by a number of pixels (negative goes up), or top or bottom; or give a target to scroll to.`,
      );
    if (action === 'request') {
      const first = (value ?? '').split('\n')[0].trim();
      if (!/^((GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+)?\S+$/i.test(first))
        throw new BuilderError(
          `Step ${n}: start a request with the method and the address, such as POST /api/orders; headers go on the lines after it, then a blank line and the body.`,
        );
    }
    if (action === 'include' && !/^[a-z0-9][a-z0-9-]{0,59}$/.test(value ?? ''))
      throw new BuilderError(
        `Step ${n}: give the name of the test whose steps run here, as it is saved (lower case, such as sign-in).`,
      );
    if (action === 'assertRequest' && !(value ?? '').trim())
      throw new BuilderError(`Step ${n}: give part of the address of the request to look for.`);
    if (action === 'upload') {
      for (const f of (value ?? '').split(',').map((x) => x.trim())) {
        if (!f || f.startsWith('/') || f.split('/').includes('..') || /^[a-z]:/i.test(f))
          throw new BuilderError(
            `Step ${n}: a file to upload is a path inside the tests folder, such as files/invoice.pdf.`,
          );
      }
    }
    const name = String(j.name ?? '')
      .trim()
      .slice(0, 80);
    const group = String(j.group ?? '')
      .trim()
      .slice(0, 60);
    const seconds = Number(j.timeout);
    const retries = Math.round(Number(j.retries));
    return {
      action,
      ...(name ? { name } : {}),
      ...(targets.length && !NO_TARGETS.has(action) ? { targets } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(via.length ? { via } : {}),
      ...(to.length ? { to } : {}),
      ...(seconds > 0 ? { timeout: Math.min(300, Math.round(seconds * 10) / 10) } : {}),
      ...(retries > 0 ? { retries: Math.min(3, retries) } : {}),
      ...(j.optional === true || j.optional === 'on' ? { optional: true } : {}),
      ...(j.shot === true || j.shot === 'on' ? { shot: true } : {}),
      ...(group ? { group } : {}),
    };
  });
}

export const slugOf = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

/** The Playwright spec agents run. The steps are embedded as JSON, so there is nothing to interpolate into code. */
export function generateSpec(title: string, steps: Step[]): string {
  return `// Generated by the no-code editor from ${slugOf(title)}.steps.json. Change the steps in the editor: this file is overwritten when you save there.
import { test } from './monitor-fixture';
import { runSteps, type Step } from './vantageprobe-steps';

const STEPS: Step[] = ${JSON.stringify(steps, null, 2)};

test(${JSON.stringify(title)}, async ({ page, monitor }) => {
  await runSteps(page, monitor, STEPS);
});
`;
}

const seedCandidates = () =>
  [
    process.env.TESTS_SEED_DIR,
    path.resolve(__dirname, '../../../tests'),
    path.resolve(__dirname, '../../tests-seed'),
    '/app/tests-seed',
  ].filter(Boolean) as string[];
async function seedFile(name: string): Promise<string | null> {
  for (const d of seedCandidates()) {
    try {
      return await fsp.readFile(path.join(d, name), 'utf8');
    } catch {
      /* next */
    }
  }
  return null;
}

/** The step runner as this control plane ships it (what the editor's live browser runs, whatever copy an agent's tests folder holds). */
export const runtimeSource = (): Promise<string | null> => seedFile('vantageprobe-steps.ts');

/** Makes sure the repo has the runtime and a fixture that reports fallbacks. Returns what it wrote, for the message. */
export async function ensureRuntime(repo: TestRepo): Promise<string[]> {
  const wrote: string[] = [];
  const rt = await seedFile('vantageprobe-steps.ts');
  if (rt) {
    const cur = await repo.read('vantageprobe-steps.ts').catch(() => '');
    if (cur !== rt) {
      await repo.write('vantageprobe-steps.ts', rt);
      wrote.push('vantageprobe-steps.ts');
    }
  }
  const fx = await repo.read('monitor-fixture.ts').catch(() => '');
  // a fixture older than locator fallbacks or page quality reports neither: replace it with the current one
  if (fx && (!fx.includes('fallbacks') || !fx.includes("from './quality'"))) {
    const seed = await seedFile('monitor-fixture.ts');
    if (seed) {
      await repo.write('monitor-fixture.ts', seed);
      wrote.push('monitor-fixture.ts');
    }
  }
  // The fixture measures page quality with quality.ts beside it: a fixture that imports it must always have the current copy.
  const fixture = fx || (await repo.read('monitor-fixture.ts').catch(() => ''));
  if (wrote.includes('monitor-fixture.ts') || fixture.includes("from './quality'")) {
    const q = await seedFile('quality.ts');
    if (q && (await repo.read('quality.ts').catch(() => '')) !== q) {
      await repo.write('quality.ts', q);
      wrote.push('quality.ts');
    }
  }
  return wrote;
}

/**
 * Brings VantageProbe's own files in a team's tests repository up to date and commits just those, so agents get them with their next sync.
 * A repository created before a feature (page quality, locator fallbacks, the step runner) otherwise keeps running the old fixture, and
 * its browser runs never report that feature. Other drafts are left alone. Returns the files it updated.
 */
export async function upgradeRuntime(repo: TestRepo, remote?: string): Promise<string[]> {
  const wrote = await ensureRuntime(repo);
  if (wrote.length)
    await repo.commitOnly(
      wrote,
      `VantageProbe: bring ${wrote.join(', ')} up to date (the previous copy is in this history)`,
      remote || undefined,
    );
  return wrote;
}

const admin = (u: User) => can(u, 'tests.edit') && !u.groups;
const SCRIPT = `
(function(){
  var list=document.getElementById('steps'), form=document.getElementById('bform'), hid=document.getElementById('stepsjson');
  var tpl=document.getElementById('steprow'); var needs=JSON.parse(document.getElementById('needs').textContent);
  var live={on:false,run:0,probe:0,probeRow:-1,taken:0,id:null,recorded:[],ready:false,drop:{},edit:{},undo:[],open:-1};
  /* ---- the secrets the steps name: which exist, and a way to add one without leaving the editor ---- */
  var sec=JSON.parse(document.getElementById('secinfo').textContent), secbox=document.getElementById('secpanel'), secDone={};
  function secNames(){var out={};[].forEach.call(list.children,function(r){['value','targets','via','to'].forEach(function(f){var el=r.querySelector('[data-f='+f+']');if(!el)return;
    var re=/\\{\\{\\s*secret\\.([A-Za-z][A-Za-z0-9_]*)\\s*\\}\\}/g,m;while((m=re.exec(el.value)))out[m[1].toUpperCase()]=1})});return Object.keys(out).sort()}
  function secDraw(){var names=secNames();if(!secbox)return;if(!names.length){secbox.hidden=true;secbox.innerHTML='';return}
    var focus=document.activeElement&&secbox.contains(document.activeElement)?document.activeElement.getAttribute('data-sec'):null;
    secbox.hidden=false;var known=sec.names;
    secbox.innerHTML='<div class="lbhead"><b>Secrets this test uses</b> <span class="mut">Added once; the test gets them on every run, with nothing to set on the check.</span></div><div class="secrows">'+names.map(function(n){
      var def=known===null?null:(known.indexOf(n)>=0||!!secDone[n]);
      if(def===null)return '<span class="chip">'+n+'</span>';
      if(def)return '<span class="chip ok">'+n+' · defined</span>';
      return '<span class="secrow"><span class="chip warn">'+n+' · not defined yet</span>'+(sec.canAdd?' <input type="password" autocomplete="new-password" data-sec="'+n+'" placeholder="Value" aria-label="Value of '+n+'"> <button type="button" class="sm" data-addsec="'+n+'">Save secret</button> <span class="mut" data-secmsg="'+n+'"></span>':' <a href="/secrets">Add it in Library</a>')+'</span>'}).join('')+'</div>';
    if(focus){var f=secbox.querySelector('[data-sec='+focus+']');if(f)f.focus()}}
  if(secbox)secbox.addEventListener('click',function(e){var b=e.target.closest('[data-addsec]');if(!b)return;var n=b.getAttribute('data-addsec'),inp=secbox.querySelector('[data-sec='+n+']'),msg=secbox.querySelector('[data-secmsg='+n+']');
    if(!inp.value){msg.textContent='Type the value first.';return}b.disabled=true;msg.textContent='Saving…';
    fetch('/settings/secrets',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({name:n,value:inp.value}),credentials:'same-origin'})
      .then(function(r){var u=new URL(r.url);if(u.searchParams.get('err')){msg.textContent=u.searchParams.get('err');b.disabled=false;return}secDone[n]=1;secDraw()},function(){msg.textContent='Could not save it.';b.disabled=false})});
  var esc=function(t){return String(t).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})};
  function mode(row){var a=row.querySelector('[data-f=action]').value, n=needs[a]||{};
    row.querySelector('[data-w=targets]').hidden=!n.target; row.querySelector('[data-w=value]').hidden=!n.value;
    row.querySelector('[data-w=via]').hidden=!n.via; row.querySelector('[data-w=to]').hidden=!n.to;
    var vf=row.querySelector('[data-f=value]');vf.placeholder=n.hint||'';vf.rows=n.multi?4:1;
    row.querySelector('[data-f=targets]').placeholder=n.targetHint||'';
    row.querySelector('[data-w=tlabel]').textContent=a==='dismissIfPresent'?'How long to wait for it (seconds)':'Time limit (seconds)';
    summary(row);}
  function summary(row){var g=function(f){return row.querySelector('[data-f='+f+']')};var p=[];
    if(g('timeout').value)p.push(g('timeout').value+' s');if(Number(g('retries').value))p.push(g('retries').value+(g('retries').value==='1'?' retry':' retries'));
    if(g('group').value)p.unshift('group '+g('group').value);if(g('optional').checked)p.push('optional');if(g('shot').checked)p.push('screenshot after');
    row.querySelector('[data-w=sum]').textContent=p.length?p.join(' · '):'';}
  function wire(row){
    row.querySelector('[data-f=action]').addEventListener('change',function(){mode(row)});
    row.querySelector('.bset').addEventListener('input',function(){summary(row)});row.querySelector('.bset').addEventListener('change',function(){summary(row)});
    row.querySelector('[data-do=remove]').addEventListener('click',function(){row.remove();num()});
    row.querySelector('[data-do=run]').addEventListener('click',function(){runRow(row,false)});
    row.querySelector('[data-do=from]').addEventListener('click',function(){runRow(row,true)});
    row.querySelector('[data-do=show]').addEventListener('click',function(){showRow(row)});
    [].forEach.call(row.querySelectorAll('.live-only'),function(b){b.disabled=!live.on});
    row.querySelector('[data-do=up]').addEventListener('click',function(){if(row.previousElementSibling)list.insertBefore(row,row.previousElementSibling);num()});
    row.querySelector('[data-do=down]').addEventListener('click',function(){if(row.nextElementSibling)list.insertBefore(row.nextElementSibling,row);num()});
    mode(row);}
  /* the one step a new test starts with, still untouched: adding steps from a recording or an import replaces it, since they bring their own first step */
  function blank(){if(list.children.length!==1)return false;var r=list.children[0],g=function(f){return r.querySelector('[data-f='+f+']').value};
    return g('action')==='goto'&&(g('value')===''||g('value')==='/')&&!g('name')&&!g('targets')&&!g('timeout')&&!g('group')&&g('retries')==='0'
      &&!r.querySelector('[data-f=optional]').checked&&!r.querySelector('[data-f=shot]').checked}
  function num(){secDraw();var last=list.children.length-1;[].forEach.call(list.children,function(r,i){r.querySelector('.n').textContent=i+1;
    r.querySelector('[data-do=up]').disabled=i===0;r.querySelector('[data-do=down]').disabled=i===last})}
  function add(step){var row=tpl.content.firstElementChild.cloneNode(true);
    if(step){row.querySelector('[data-f=action]').value=step.action;row.querySelector('[data-f=name]').value=step.name||'';
      row.querySelector('[data-f=targets]').value=(step.targets||[]).join('\\n');row.querySelector('[data-f=value]').value=step.value||'';
      row.querySelector('[data-f=via]').value=(step.via||[]).join('\\n');row.querySelector('[data-f=to]').value=(step.to||[]).join('\\n');
      row.querySelector('[data-f=group]').value=step.group||'';row.querySelector('[data-f=timeout]').value=step.timeout||'';row.querySelector('[data-f=retries]').value=String(step.retries||0);
      row.querySelector('[data-f=optional]').checked=!!step.optional;row.querySelector('[data-f=shot]').checked=!!step.shot;
      if(step.timeout||step.retries||step.optional||step.shot||step.group)row.querySelector('.bset').open=true;}
    list.appendChild(row);wire(row);num();return row;}
  document.getElementById('addstep').addEventListener('click',function(){add({action:'click'}).querySelector('[data-f=action]').focus()});
  JSON.parse(document.getElementById('initial').textContent).forEach(add);
  function imp(text){var arr;try{arr=JSON.parse(text)}catch(e){return 'That is not valid JSON.'}
    if(!Array.isArray(arr))return 'Expected a list of steps.';var known=Object.keys(needs);
    var ok=arr.filter(function(s){return s&&known.indexOf(s.action)>=0});if(!ok.length)return 'No steps found in that.';
    if(blank())list.innerHTML='';
    ok.forEach(add);form.dataset.dirty='1';return ok.length+' step'+(ok.length===1?'':'s')+' imported.';}
  var hm=/^#recording=([A-Za-z0-9_-]+)/.exec(location.hash),imsg=document.getElementById('imsg');
  if(hm){try{var bin=atob(hm[1].replace(/-/g,'+').replace(/_/g,'/'));var txt=new TextDecoder().decode(Uint8Array.from(bin,function(c){return c.charCodeAt(0)}));
    var res=imp(txt);if(imsg)imsg.textContent=res+' Review them, name the test and save.';}catch(e){if(imsg)imsg.textContent='The recording could not be read.'}history.replaceState(null,'',location.pathname+location.search);}
  var ib=document.getElementById('imp');if(ib)ib.addEventListener('click',function(){var r=imp(document.getElementById('itext').value);if(imsg)imsg.textContent=r;});
  if(!list.children.length)add({action:'goto',value:'/'});
  function collect(){return [].map.call(list.children,function(r){var g=function(f){return r.querySelector('[data-f='+f+']').value};
      var c=function(f){return r.querySelector('[data-f='+f+']').checked};
      return{action:g('action'),name:g('name'),targets:g('targets').split('\\n'),value:g('value'),via:g('via').split('\\n'),to:g('to').split('\\n'),
        timeout:g('timeout'),retries:g('retries'),optional:c('optional'),shot:c('shot'),group:g('group')}})}
  form.addEventListener('submit',function(){hid.value=JSON.stringify(collect())});
  list.addEventListener('input',secDraw);list.addEventListener('change',secDraw);secDraw();
  /* ---- a live browser beside the steps ---- */
  var frame=document.getElementById('lframe'),lstate=document.getElementById('lstate'),lgo=document.getElementById('lgo'),lfoot=document.getElementById('lfoot'),
    ladd=document.getElementById('ladd'),lclose=document.getElementById('lclose'),lurl=document.getElementById('lurl');
  function say(t,bad){if(lstate){lstate.textContent=t||'';lstate.className='mut'+(bad?' bad':'')}}
  function setLive(on){live.on=on;[].forEach.call(document.querySelectorAll('.live-only'),function(b){b.disabled=!on})}
  function sendLive(m){if(frame&&frame.contentWindow)frame.contentWindow.postMessage(m,location.origin)}
  function idx(row){return [].indexOf.call(list.children,row)}
  var lfresh=document.getElementById('lfresh'),lreset=document.getElementById('lreset');
  try{if(lfresh&&localStorage.getItem('vantageprobe-live-fresh')==='0')lfresh.checked=false}catch(e){}
  if(lfresh)lfresh.addEventListener('change',function(){try{localStorage.setItem('vantageprobe-live-fresh',lfresh.checked?'1':'0')}catch(e){}});
  if(lreset)lreset.addEventListener('click',function(){live.run++;sendLive({type:'vantageprobe-reset'});say('A clean browser is opening…')});
  function runRow(row,fromHere){var i=idx(row),fresh=!!(lfresh&&lfresh.checked);live.run++;
    [].forEach.call(list.children,function(r,k){if(fresh?(fromHere||k<=i):(k>=i&&(fromHere||k===i))){var x=r.querySelector('[data-w=res]');x.hidden=false;x.innerHTML='<span class="mut">Waiting…</span>'}});
    sendLive({type:'vantageprobe-run',steps:collect(),from:fresh?0:i,to:fromHere?undefined:i,run:live.run,fresh:fresh});say(fresh?'Opening a clean browser and running from the first step…':'Running…')}
  function showRow(row){var i=idx(row),a=row.querySelector('[data-f=action]').value;
    var t=row.querySelector('[data-f=targets]').value.split('\\n').map(function(x){return x.trim()}).filter(Boolean);
    if(!t.length){say('This step has no target to look for.',1);return}
    live.probe++;live.probeRow=i;var x=row.querySelector('[data-w=res]');x.hidden=false;x.innerHTML='<span class="mut">Looking…</span>';
    sendLive({type:'vantageprobe-probe',targets:t,n:live.probe,hidden:/^(check|uncheck|assertChecked|assertUnchecked|upload)$/.test(a)})}
  function showResult(r){
    if(r.k==='step'&&r.run===live.run){var row=list.children[r.i];if(!row)return;var res=row.querySelector('[data-w=res]');res.hidden=false;
      res.innerHTML=r.state==='running'?'<span class="mut">Running…</span>':r.state==='ok'
        ?'<div class="ok">✓ '+r.ms+' ms'+(r.used?' · found by <span class="mono">'+esc(r.used)+'</span>'+(r.index>0?' (fallback '+(r.index+1)+')':''):'')+(r.waited>=1000?' · waited '+(r.waited/1000).toFixed(1)+' s for it to be there':'')+'</div>'
        :'<div class="bad">✗ '+esc(r.error||'failed')+'</div>'}
    else if(r.k==='done'&&r.run===live.run)say(r.ok?'Done.':'Stopped at a step that failed.',!r.ok);
    else if(r.k==='probe'&&r.n===live.probe&&live.probeRow>=0){var rw=list.children[live.probeRow];if(!rw)return;var out=rw.querySelector('[data-w=res]');out.hidden=false;
      out.innerHTML=r.rows.map(function(q){var n=q.visible||q.matches;
        if(q.error)return '<div class="bad">✗ <span class="mono">'+esc(q.target)+'</span>: '+esc(q.error)+'</div>';
        if(!q.matches)return '<div class="bad">✗ <span class="mono">'+esc(q.target)+'</span> finds nothing on this page</div>';
        if(q.visible>1||(q.visible===0&&q.matches>1))return '<div class="warn">⚠ <span class="mono">'+esc(q.target)+'</span> finds '+n+' elements, so the runner skips it. Make it more specific.</div>';
        return '<div class="ok">✓ <span class="mono">'+esc(q.target)+'</span> finds exactly one'+(q.of?' (number '+(q.nth+1)+' of '+q.of+' with that name)':q.visible===0?' (hidden)':'')+'</div>'}).join('')}
    else if(r.k==='note')say(r.message,1)}
  if(lgo)lgo.addEventListener('click',function(){var u=lurl.value.trim();if(!u){say('Enter the address of the page to open.',1);return}
    lgo.disabled=true;say('Starting a browser on the agent…');
    fetch('/tests/record/start',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'},credentials:'same-origin',
      body:'url='+encodeURIComponent(u)+'&agent='+encodeURIComponent(document.getElementById('lagent').value)})
    .then(function(r){return r.json().then(function(j){return{ok:r.ok,j:j}})}).then(function(x){lgo.disabled=false;
      if(!x.ok){say(x.j.error||'The browser could not be started.',1);return}
      live.id=x.j.id;live.heard=false;live.ready=false;live.taken=0;live.recorded=[];resetPending();drawPending();frame.hidden=false;lfoot.hidden=false;frame.src='/tests/record/'+x.j.id+'?embed=1';say('Opening the page…');var rid=x.j.id;
      setTimeout(function(){if(live.id===rid&&!live.heard)say('The browser started but nothing has shown up here. If the frame stays blank, something in front of this server may be stopping its pages from being shown inside another page (an X-Frame-Options or frame-ancestors header). Record from the full page instead: /tests/record',1)},12000)})
    .catch(function(){lgo.disabled=false;say('Could not reach the control plane.',1)})});
  if(lclose)lclose.addEventListener('click',function(){sendLive({type:'vantageprobe-stop'});frame.hidden=true;lfoot.hidden=true;resetPending();live.recorded=[];drawPending();setLive(false);say('The browser was closed.')});
  /* what the browser recorded and has not been added yet: shown as a list the person can correct first */
  var lpend=document.getElementById('lpend'),lplist=document.getElementById('lplist'),lpcount=document.getElementById('lpcount'),lpundo=document.getElementById('lpundo'),pendKey='';
  var LPL={goto:'Go to',click:'Click',dblclick:'Double-click',fill:'Type',press:'Press',select:'Choose',check:'Tick',uncheck:'Untick',assertText:'Check text',assertVisible:'Check visible',assertPopulated:'Check has data',assertLoaded:'Check has a value',screenshot:'Screenshot'};
  function shown(i){var s=live.recorded[i],e=live.edit[i];return e?Object.assign({},s,e):s}
  function pendingIdx(){var r=[];for(var i=live.taken;i<live.recorded.length;i++)if(!live.drop[i])r.push(i);return r}
  function resetPending(){live.drop={};live.edit={};live.undo=[];live.open=-1;pendKey=''}
  function drawPending(){
    if(!lpend)return;var idxs=pendingIdx();
    lpend.hidden=!(live.recorded.length>live.taken);
    if(lplist.contains(document.activeElement)&&document.activeElement.tagName==='INPUT')return; /* a step being edited is never redrawn under the person's hands */
    var key=JSON.stringify([idxs.map(shown),live.open,live.undo.length]);if(key===pendKey)return;pendKey=key;
    lplist.innerHTML=idxs.map(function(i,k){var s=shown(i),main=s.name||LPL[s.action]||s.action,detail=s.value||'';
      var h='<li data-i="'+i+'"><div class="lprow"><span class="n">'+(k+1)+'</span><div class="t">'+esc(main)+(detail?'<small>'+esc(detail)+'</small>':'')+'</div>'
        +'<button type="button" data-lp="edit" aria-label="Edit step '+(k+1)+'" title="Change its name or text">✎</button>'
        +'<button type="button" data-lp="drop" aria-label="Remove step '+(k+1)+'" title="Do not add this step">×</button></div>';
      if(live.open===i)h+='<div class="lpedit"><label>Name<input type="text" data-lp="name" value="'+esc(s.name||'')+'" placeholder="'+esc(LPL[s.action]||s.action)+'"></label>'
        +(s.value!==undefined&&s.value!==null?'<label>Text<input type="text" data-lp="value" value="'+esc(s.value)+'"></label>':'')+'</div>';
      return h+'</li>'}).join('');
    lpcount.textContent=idxs.length?'('+idxs.length+')':'';lpundo.hidden=!live.undo.length;
    if(ladd){ladd.hidden=idxs.length<1;ladd.textContent='Add the '+idxs.length+' step'+(idxs.length===1?'':'s')+' recorded in the browser'}}
  if(lplist){
    lplist.addEventListener('click',function(e){var b=e.target.closest&&e.target.closest('button[data-lp]');if(!b)return;var i=Number(b.closest('li').getAttribute('data-i'));
      if(b.getAttribute('data-lp')==='drop'){live.drop[i]=true;live.undo.push(i);if(live.open===i)live.open=-1}
      else live.open=live.open===i?-1:i;
      drawPending()});
    lplist.addEventListener('input',function(e){var f=e.target.getAttribute&&e.target.getAttribute('data-lp');if(f!=='name'&&f!=='value')return;var i=Number(e.target.closest('li').getAttribute('data-i'));
      (live.edit[i]=live.edit[i]||{})[f]=e.target.value;var row=e.target.closest('li').querySelector('.t');var s=shown(i);row.innerHTML=esc(s.name||LPL[s.action]||s.action)+(s.value?'<small>'+esc(s.value)+'</small>':'');pendKey=''})}
  if(lpundo)lpundo.addEventListener('click',function(){var i=live.undo.pop();if(i!==undefined)delete live.drop[i];drawPending()});
  if(ladd)ladd.addEventListener('click',function(){ladd.disabled=true;live.flushing=function(steps){ladd.disabled=false;live.flushing=null;if(steps)live.recorded=steps;if(blank())list.innerHTML='';pendingIdx().forEach(function(i){add(shown(i))});live.taken=live.recorded.length;resetPending();ladd.hidden=true;drawPending();form.dataset.dirty='1'};/* the browser records what it is holding (the field typed in and not left) and says when it has: the steps come back with that */sendLive({type:'vantageprobe-flush'});setTimeout(function(){if(live.flushing)live.flushing(null)},6000)});
  window.addEventListener('message',function(e){if(e.origin!==location.origin||!e.data)return;var m=e.data;
    if(m.type==='vantageprobe-error'){say(m.message,1);return}
    if(m.type==='vantageprobe-flushed'){if(live.flushing)live.flushing(m.steps);return}
    if(m.type!=='vantageprobe-live')return;live.heard=true;
    if(m.status==='failed'||m.status==='ended'){setLive(false);say(m.status==='failed'?(m.error||'The browser could not be started.'):'The browser session ended. Open a new one to keep trying steps.',m.status==='failed');return}
    setLive(!!m.drawn);
    if(m.drawn&&!live.ready){live.ready=true;say('Ready. ▶ runs a step here, ▶▶ runs from it, ◎ outlines its target and counts what it finds.')}
    live.recorded=m.steps||[];drawPending();
    (m.results||[]).forEach(showResult)});
  var firstGoto=JSON.parse(document.getElementById('initial').textContent).filter(function(x){return x.action==='goto'&&/^https?:\\/\\//.test(x.value||'')})[0];
  if(lurl&&firstGoto)lurl.value=firstGoto.value;
  window.addEventListener('beforeunload',function(e){if(form.dataset.dirty){e.preventDefault();e.returnValue=''}});
  form.addEventListener('input',function(){form.dataset.dirty='1'});form.addEventListener('submit',function(){delete form.dataset.dirty});
})();`;

const TARGET_HINTS: Record<string, string> = {
  check: 'The box itself, one way per line:\ncss=#terms\nlabel=I agree',
  uncheck: 'The box itself, one way per line:\ncss=#terms\nlabel=I agree',
  dragTo: 'What to drag, one way per line',
  dismissIfPresent: 'The button that closes it:\nrole=button[name="Accept"]',
  upload: 'The file input:\ncss=input[type=file]',
  capture: "The element to read (its text, or a field's value)",
  assertPopulated:
    'The table, list or panel, one way per line. Pick it in a recording with Add a check › a table or list has data.',
  assertLoaded:
    'The element that shows the value, one way per line (not by its text: that is what changes)',
  screenshot: 'Optional: wait until this is on the page before the picture:\ncss=#results',
  totp: 'The field the code goes in:\nlabel=Verification code',
  messageCode: 'The field the code goes in:\nlabel=Verification code',
  scroll: 'Optional: the element to scroll into view (leave empty to scroll the page)',
};
const HINTS: Record<string, string> = {
  upload: 'files/invoice.pdf (a path in the tests folder; several with commas)',
  capture: 'a name, then use {{capture.NAME}} in later steps',
  assertValue: 'the value the field should have',
  assertSelected: 'the option that should be selected',
  assertPopulated: 'fewest rows with data (optional: 1 when empty). It waits for them to arrive.',
  assertLoaded:
    'a pattern the value must match, such as \\d+ for a number (optional). It waits for the value to arrive.',
  screenshot: 'extra milliseconds to wait first (optional: the page is always waited for)',
  waitUrl: 'part of the address to wait for, such as /confirmation',
  goto: '/ or https://… or {{var.baseUrl}}/login',
  fill: 'text to type, or {{secret.PASSWORD}}',
  press: 'Enter, Tab, Control+K…',
  select: 'option label or value; several (a list that allows more than one) on lines of their own',
  waitText: 'text that should appear',
  assertText: 'text the element should contain',
  assertUrl: 'part of the address, such as /checkout',
  waitMs: 'milliseconds, e.g. 1500',
  totp: '{{secret.MFA_KEY}}: the authenticator key (base32 or otpauth://) kept as a secret',
  messageCode:
    'the inbox the code is sent to, such as sms-login (Library › Connections); optionally a pattern: sms-login /code: (\\d+)/. Waits up to the step time limit (60 s) for a new message.',
  scroll: 'pixels down (negative: up), top or bottom (optional with a target)',
  request:
    'POST /api/orders\nContent-Type: application/json\n\n{"sku":"A1"}   (uses the browser\'s cookies; fails on 400 or more)',
  include: 'the name of the test whose steps run here, such as sign-in',
  assertRequest: 'part of the address, then a status: api/cart 200 (or /a pattern/)',
  assertDownload: 'part of the file name, such as .csv (optional)',
  assertScript:
    'document.querySelectorAll(".item").length > 2   (must come out true; retried until the time limit)',
};

/** A browser on an agent, shown beside the steps: a step can be tried against the real page, a target can be outlined and counted. */
function livePanel(agents: { id: string; name: string; site: string; note?: string }[]) {
  return html`<div id="livebox" class="livebox">
    <div class="lbhead"><b>Try it in a live browser</b> <span class="mut">Run a step on the real page, see how many elements a target finds, and outline the one it picks.</span></div>
    ${
      agents.length
        ? html`<div id="livestart" class="lbform"><select id="lagent" aria-label="Agent">${agents.map((a) => html`<option value="${a.id}">${a.name}${a.site ? ` · ${a.site}` : ''}${a.note ? ` — ${a.note}` : ''}</option>`)}</select>
      <input type="text" id="lurl" placeholder="https://shop.example.com" aria-label="Page to open" autocomplete="off"> <button type="button" class="sm pri" id="lgo">Open a browser</button></div>`
        : html`<p class="mut" style="margin:6px 0 0">No agent with a browser is online, so there is nothing to try steps on. <a href="/agents">Agents</a></p>`
    }
    <p class="mut" id="lstate" role="status"></p>
    <div class="lwork"><iframe id="lframe" title="Live browser" hidden></iframe>
    <div id="lpend" hidden><div class="lphead"><b>Recorded in the browser</b> <span class="mut" id="lpcount"></span> <button type="button" class="sm" id="lpundo" hidden>Undo remove</button></div><ol id="lplist" class="lplist"></ol><p class="mut lphint">Nothing is added to the test until you press the button below. Remove a click you made by mistake, or open a step to change its name or text.</p></div></div>
    <div id="lfoot" hidden><label class="lfresh" title="Cookies, storage and the basket start empty each time, so a pop-up shows again. The steps before this one run first to get back to it."><input type="checkbox" id="lfresh" checked> Start each run in a clean browser</label> <button type="button" class="sm" id="lreset">Start over</button> <button type="button" class="sm" id="ladd" hidden>Add the steps recorded in the browser</button> <button type="button" class="sm" id="lclose">Close the browser</button></div>
  </div>`;
}

export function builderPage(
  u: User,
  d: {
    name: string;
    steps: Step[];
    existing: boolean;
    releaseBase: string;
    /** Agents that can open a live browser for trying steps. */
    agents?: { id: string; name: string; site: string; note?: string }[];
    spec?: string;
    error?: string;
    ok?: string;
    /** Which secrets exist (null when this person may not see them) and whether they may add one here. */
    secrets?: { names: string[] | null; canAdd: boolean };
  },
) {
  const needs = Object.fromEntries(
    ACTIONS.map((a) => [
      a,
      {
        target: NEEDS_TARGET[a] === 'yes' || NEEDS_TARGET[a] === 'optional',
        value: !!NEEDS_VALUE[a] || OPTIONAL_VALUE.has(a),
        multi: MULTILINE_VALUE.has(a),
        hint: HINTS[a] ?? '',
        via: a === 'check' || a === 'uncheck',
        to: a === 'dragTo',
        targetHint: TARGET_HINTS[a] ?? '',
      },
    ]),
  );
  const canEdit = admin(u);
  return layout(
    'No-code test',
    u,
    '/tests',
    html`
    <div class="head"><div><h1>${d.existing ? `Edit ${d.name}` : 'New no-code test'}</h1><div class="sub">Describe what a person does, step by step. Give a step more than one way to find its target and the test keeps working when a page changes: it tells you which fallback it used.</div></div>
      <div class="right"><a class="btn" href="/tests">Back to tests</a></div></div>
    ${d.error ? html`<div class="err" role="alert">${d.error}</div>` : ''}${d.ok ? html`<div class="note" role="status">${d.ok}</div>` : ''}
    <form method="post" action="/tests/builder" id="bform" class="card">
      <div class="row"><div><label for="bname">Test name</label><input id="bname" type="text" name="name" value="${d.name}" required maxlength="60" placeholder="Login and add to cart" ${d.existing ? raw('readonly') : ''}></div><div></div></div>
      <input type="hidden" name="steps" id="stepsjson">
      ${canEdit ? livePanel(d.agents ?? []) : ''}
      <div id="secpanel" class="livebox" hidden></div>
      <div id="steps" class="bsteps"></div>
      ${canEdit ? html`<p><button type="button" class="sm" id="addstep">+ Add a step</button> <a class="btn sm" href="/tests/record" title="Do it once in a browser on one of your agents and the steps are filled in for you">Record in a browser</a></p>` : ''}
      ${
        canEdit
          ? html`<details class="mut" style="margin:8px 0"><summary style="cursor:pointer">Import recorded steps</summary>
        <p>Prefer your own browser? Record a flow with the VantageProbe Recorder extension, then choose <b>Open in VantageProbe editor</b>, or paste its JSON here.</p>${extensionDownload(d.releaseBase, 'recorder')}
        <textarea id="itext" rows="4" class="mono" aria-label="Recorded steps as JSON" placeholder='[{"action":"goto","value":"/"}]'></textarea><p><button type="button" class="sm" id="imp">Import</button></p></details>`
          : ''
      }
      <p class="mut" id="imsg" role="status"></p>
      <details class="mut" style="margin:8px 0"><summary style="cursor:pointer">How to write a target</summary>
        <p>One per line, best first. The first one that finds exactly one visible element is used; later lines are fallbacks. To pick the second of several that share a name, add <span class="mono">&gt;&gt; nth=1</span> to the target. Text is matched whole (<span class="mono">label=Name</span> is not "Last name"), and a line that finds several elements is skipped rather than guessed.</p>
        <p class="mono">role=button[name="Add to cart"]<br>text=Add to cart<br>label=Email<br>placeholder=Search products<br>testid=add-to-cart<br>css=#add<br>xpath=//button[@id='add']</p>
        <p>Use <span class="mono">{{var.NAME}}</span> for team variables and <span class="mono">{{secret.NAME}}</span> for secrets. A secret is added once, here or in the Library; naming it in a step is all the test and its check need.</p></details>
      ${canEdit ? html`<button class="pri">Save draft</button> <span class="mut">Then deploy from the Tests page. A browser check runs <span class="mono">${slugOf(d.name || 'name')}.spec.ts</span>.</span>` : html`<p class="mut">Only team admins can change tests.</p>`}
    </form>
    ${d.spec ? html`<h2>Generated test</h2><pre class="mono card" data-copy="the test code" tabindex="0" aria-label="Generated test code" style="overflow:auto;font-size:12px;color:var(--ink)">${d.spec}</pre>` : ''}
    <template id="steprow"><div class="brow"><div class="n mono">1</div>
      <div class="bf"><div class="bline"><select data-f="action" aria-label="Action">${GROUPS.map(([g, list]) => html`<optgroup label="${g}">${list.map((a) => html`<option value="${a}">${LABEL[a]}</option>`)}</optgroup>`)}</select>
        <input type="text" data-f="name" placeholder="Step name (optional)" aria-label="Step name" maxlength="80"></div>
        <div data-w="targets"><textarea data-f="targets" rows="2" placeholder="role=button[name=&quot;Sign in&quot;]&#10;text=Sign in&#10;css=#signin" aria-label="Targets, one per line, best first"></textarea></div>
        <div data-w="via"><div class="hint" style="margin:0 0 4px">If the box is hidden behind a custom control, click this instead (optional)</div><textarea data-f="via" rows="2" placeholder="Click this if the box is hidden behind a custom control (optional):&#10;text=Send me the newsletter" aria-label="Control to click when the box is hidden, one per line"></textarea></div>
        <div data-w="to"><div class="hint" style="margin:0 0 4px">Where to drop it</div><textarea data-f="to" rows="2" placeholder="Where to drop it, one way per line" aria-label="Drop targets, one per line"></textarea></div>
        <div data-w="value"><textarea data-f="value" rows="1" aria-label="Value" maxlength="2000" class="bval"></textarea></div>
        <details class="bset"><summary>Settings <span class="mut" data-w="sum"></span></summary>
          <div class="bset-grid"><label><span data-w="tlabel">Time limit (seconds)</span> <input type="number" data-f="timeout" min="0.5" max="300" step="0.5" placeholder="default"></label>
            <label>Retries <select data-f="retries"><option value="0">none</option><option value="1">1</option><option value="2">2</option><option value="3">3</option></select></label>
            <label>Group <input type="text" data-f="group" maxlength="60" placeholder="e.g. Log in" list="groups-in-use"></label>
            <label class="optrow"><input type="checkbox" data-f="optional"> <span><b>Optional</b><span class="hint">If it fails, note it and carry on.</span></span></label>
            <label class="optrow"><input type="checkbox" data-f="shot"> <span><b>Screenshot after this step</b><span class="hint">Kept on every run, unless the check or team keeps screenshots only for failed runs.</span></span></label></div></details>
        <div class="bres" data-w="res" role="status" hidden></div></div>
      <div class="bctl"><button type="button" class="sm live-only" data-do="run" aria-label="Run this step" title="Run this step in the live browser (in a clean browser, after the steps before it, when that is ticked)" disabled>▶</button><button type="button" class="sm live-only" data-do="from" aria-label="Run from here" title="Run this step and the ones after it (everything from the first step in a clean browser, when that is ticked)" disabled>▶▶</button><button type="button" class="sm live-only" data-do="show" aria-label="Show the target" title="Outline the target on the live page and count what it finds" disabled>◎</button><button type="button" class="sm" data-do="up" aria-label="Move this step up" title="Move this step up">↑</button><button type="button" class="sm" data-do="down" aria-label="Move this step down" title="Move this step down">↓</button><button type="button" class="sm dng" data-do="remove" aria-label="Remove this step" title="Remove this step">×</button></div></div></template>
    ${
      canEdit && d.existing
        ? html`<form method="post" action="/tests/delete" class="inline" style="margin-top:6px" data-confirm-title="Delete this test?" data-confirm="Its steps and generated file are removed. This is a draft until you deploy it; Discard brings it back." data-confirm-ok="Delete"><input type="hidden" name="path" value="${d.name}.steps.json"><button class="sm dng">Delete this test</button></form>`
        : ''
    }
    <script type="application/json" id="secinfo">${raw(JSON.stringify(d.secrets ?? { names: null, canAdd: false }).replace(/</g, '\\u003c'))}</script>
    <script type="application/json" id="needs">${raw(JSON.stringify(needs).replace(/</g, '\\u003c'))}</script>
    <script type="application/json" id="initial">${raw(JSON.stringify(d.steps).replace(/</g, '\\u003c'))}</script>
    <script>${raw(SCRIPT)}</script>
    <style>.bsteps{display:grid;gap:10px;margin:12px 0}.brow{display:flex;gap:12px;align-items:flex-start;padding:12px;border:1px solid var(--line);border-radius:10px;background:var(--panel)}
      .brow .n{width:24px;color:var(--mut);padding-top:8px}.bf{flex:1;display:grid;gap:8px;min-width:0}.bline{display:flex;gap:8px}.bline select{width:190px;flex:none}.bline input{flex:1}
      .bf textarea{font-family:var(--mono,monospace);font-size:12.5px}.bval{width:100%;box-sizing:border-box;resize:vertical;min-height:34px}.lwork{display:grid;gap:12px;align-items:start;grid-template-columns:minmax(0,1fr)}@media (min-width:1100px){.lwork:has(#lpend:not([hidden])){grid-template-columns:minmax(0,1fr) 300px}.lwork #lpend{position:sticky;top:12px}.lwork .lplist{max-height:60vh}}.lplist{list-style:none;margin:6px 0;padding:0;display:grid;gap:6px;max-height:40vh;overflow:auto}.lplist li{border:1px solid var(--line);border-radius:8px;background:var(--panel);padding:6px 8px;font-size:13.5px}
      .lprow{display:grid;grid-template-columns:22px 1fr auto auto;gap:8px;align-items:start}.lprow .n{color:var(--mut);font-variant-numeric:tabular-nums}.lprow .t{min-width:0;overflow-wrap:anywhere}.lprow .t small{display:block;color:var(--mut);font-size:12px}
      .lprow button{border:0;background:none;color:var(--mut);cursor:pointer;font-size:15px;line-height:1;padding:2px 4px}.lprow button[data-lp=drop]:hover{color:var(--bad)}.lprow button:hover{color:var(--ink)}
      .lpedit{display:grid;gap:6px;margin-top:6px}.lpedit label{display:grid;gap:2px;font-size:12px;color:var(--mut)}.lpedit input{font-size:13px}.lphead{display:flex;gap:8px;align-items:center;margin-top:8px}.lphint{font-size:12.5px;margin:4px 0}
      .livebox{border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:12px 0;background:var(--sub)}.lbhead{margin-bottom:6px}.lbform{display:flex;gap:8px;flex-wrap:wrap}.lbform input{flex:1;min-width:220px}#lframe{width:100%;aspect-ratio:25/16;display:block;border:1px solid var(--line);border-radius:8px;background:var(--panel);margin-top:8px}#lfoot{display:flex;gap:8px 12px;margin-top:8px;flex-wrap:wrap;align-items:center}.lfresh{display:inline-flex;gap:6px;align-items:center;font-size:13px}.bres{font-size:13px;line-height:1.5}.bres .ok{color:var(--ok)}.bres .bad{color:var(--bad)}.bres .warn{color:var(--warn,#b45309)}.bres div{overflow-wrap:anywhere}.bctl{flex-wrap:wrap;justify-content:flex-end;max-width:150px}.bset summary{cursor:pointer;color:var(--ink2);font-size:13px}.bset-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:4px 16px;margin-top:8px}.bset-grid>label:not(.optrow){display:block}.bset-grid input[type=number],.bset-grid select{width:100%}.bctl{display:flex;gap:4px}[hidden]{display:none!important}</style>`,
  );
}

export function registerBuilder(
  ui: FastifyInstance,
  cfg: Config,
  page: (reply: FastifyReply, body: string) => FastifyReply,
  db: Db,
): void {
  const U = (req: FastifyRequest): User => req.user!;
  const liveAgents = (req: FastifyRequest) => browserAgents(db, U(req).orgId);
  /** The secrets the editor can show the state of, and whether this person may add one from it. */
  const secretInfo = async (req: FastifyRequest) => ({
    names: can(U(req), 'secrets.view')
      ? (
          await db.query('SELECT name FROM secrets WHERE org_id = $1 ORDER BY name', [U(req).orgId])
        ).rows.map((r) => r.name as string)
      : null,
    canAdd: can(U(req), 'secrets.edit'),
  });
  const repoOf = (req: FastifyRequest) => getRepo(orgTestsDir(cfg.testsDir, U(req).orgSlug));

  ui.get('/tests/builder', async (req, reply) => {
    const name = slugOf(String((req.query as Input).name ?? ''));
    if (!name)
      return page(
        reply,
        builderPage(U(req), {
          releaseBase: cfg.releaseBase,
          agents: await liveAgents(req),
          secrets: await secretInfo(req),
          name: '',
          steps: [],
          existing: false,
        }),
      );
    const repo = await repoOf(req);
    try {
      const steps = JSON.parse(await repo.read(`${name}.steps.json`)) as Step[];
      return page(
        reply,
        builderPage(U(req), {
          releaseBase: cfg.releaseBase,
          agents: await liveAgents(req),
          secrets: await secretInfo(req),
          name,
          steps,
          existing: true,
          spec: await repo.read(`${name}.spec.ts`).catch(() => undefined),
        }),
      );
    } catch {
      return page(
        reply.code(404),
        builderPage(U(req), {
          releaseBase: cfg.releaseBase,
          agents: await liveAgents(req),
          secrets: await secretInfo(req),
          name: '',
          steps: [],
          existing: false,
          error: `There is no no-code test called ${name}.`,
        }),
      );
    }
  });

  ui.post('/tests/builder', async (req, reply) => {
    const b = req.body as Input;
    const title = String(b.name ?? '').trim();
    const name = slugOf(title);
    let steps: Step[] = [];
    try {
      steps = JSON.parse(String(b.steps ?? '[]'));
    } catch {
      steps = [];
    }
    const repo = await repoOf(req);
    const exists = name
      ? await repo.read(`${name}.steps.json`).then(
          () => true,
          () => false,
        )
      : false;
    const liveAgentsNow = await liveAgents(req);
    const secretsNow = await secretInfo(req);
    const again = (error: string) =>
      page(
        reply.code(400),
        builderPage(U(req), {
          releaseBase: cfg.releaseBase,
          agents: liveAgentsNow,
          secrets: secretsNow,
          name: title,
          steps: Array.isArray(steps) ? steps : [],
          existing: exists,
          error,
        }),
      );
    if (!name) return again('Give the test a name.');
    try {
      const clean = validateSteps(steps);
      // a test that runs another's steps: that test has to be there (deployed with it), and not be this one
      for (const [i, st] of clean.entries()) {
        if (st.action !== 'include') continue;
        if (st.value === name)
          throw new BuilderError(`Step ${i + 1}: a test cannot run its own steps.`);
        const there = await repo.read(`${st.value}.steps.json`).then(
          () => true,
          () => false,
        );
        if (!there)
          throw new BuilderError(
            `Step ${i + 1}: there is no test called ${st.value}. Save that test first (in the editor), then run it from here.`,
          );
      }
      const wrote = await ensureRuntime(repo);
      await repo.write(`${name}.steps.json`, JSON.stringify(clean, null, 2) + '\n');
      const spec = generateSpec(title, clean);
      await repo.write(`${name}.spec.ts`, spec);
      const note = `Saved as a draft: ${name}.spec.ts${wrote.length ? ` (also updated ${wrote.join(' and ')} so steps and fallbacks work)` : ''}. Deploy it from the Tests page, then create a browser check that runs ${name}.spec.ts.`;
      return page(
        reply,
        builderPage(U(req), {
          releaseBase: cfg.releaseBase,
          agents: await liveAgents(req),
          secrets: await secretInfo(req),
          name,
          steps: clean,
          existing: true,
          spec,
          ok: note,
        }),
      );
    } catch (e) {
      if (e instanceof BuilderError || e instanceof RepoError) return again(e.message);
      throw e;
    }
  });
}
