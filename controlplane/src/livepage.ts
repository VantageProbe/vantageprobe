import { hint } from './agentchannel';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { User } from './auth';
import type { Db } from './db';
import { runProgress, scheduleOf } from './dispatch';
import { html, layout, raw, type Input } from './views';
import type { CheckRow } from './dbtypes';
import { param } from './input';

const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const jobIds = (v: unknown) =>
  String(v ?? '')
    .split(',')
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0)
    .slice(0, 50);

// The page that follows an on-demand test: one card per agent with where it stands, and for a
// browser check the step it is on, the
// steps already done and a picture of the page. A single run opens its result by itself when it
// finishes.
const SCRIPT = `(function(){
var root=document.getElementById('live');if(!root)return;
var id=root.dataset.check,jobs=root.dataset.jobs,t0=Date.now(),single=jobs.indexOf(',')<0,browser=root.dataset.type==='browser',cards={},seen={},expect=null,stopped=false,fails=0,timer=null,busy=false;
var banner=document.getElementById('livebanner'),cancelAll=document.getElementById('livecancelall');
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function ms(n){return n==null?'':n<1000?n+' ms':(n/1000).toFixed(n<10000?2:1)+' s'}
var label={waiting:'Waiting for the agent',running:'Running',finishing:'Saving the evidence',passed:'Passed',failed:'Failed',expired:'The agent did not report back',cancelled:'Cancelled'};
var offline=JSON.parse(root.dataset.offline||'[]');
var cancelling={};
function isOpen(r){return r.state==='waiting'||r.state==='running'||r.state==='finishing'}
function card(r){var c=cards[r.job_id];if(!c){c=document.createElement('section');c.className='livecard';root.appendChild(c);cards[r.job_id]=c;
c.innerHTML='<header class="lh"><span class="dot"></span><b class="ln"></b><span class="lstate"></span><span class="lel"></span></header><ol class="lphases"><li data-p="q"><i></i><b>Queued</b><small></small></li><li data-p="r"><i></i><b>Running</b><small></small></li><li data-p="s"><i></i><b>Saving</b><small></small></li><li data-p="d"><i></i><b>Result</b><small></small></li></ol><div class="llimit" hidden><span class="llbar"><i></i></span><span class="lltext"></span></div><dl class="lfacts"></dl><div class="lnote mut"></div><div class="lbody" hidden><img class="lframe" alt="What the page looks like right now" hidden><ol class="lsteps"></ol></div><div class="lfoot"><button type="button" class="btn sm lcancel">Cancel</button><span class="lact"></span></div>';
c.querySelector('.lcancel').addEventListener('click',function(){cancel([r.job_id])})}return c}
function note(r,lv,elapsed){
if(r.state==='waiting')return offline.indexOf(r.agent)>=0?'This agent looks offline. The test starts when it reconnects.':(r.scheduled_running?'A scheduled run of this check is in progress on this agent. This test runs on its own, so the scheduled run still counts as usual.':'');
if(r.state==='running'){
 if(browser&&!(lv&&(lv.steps&&lv.steps.length||lv.frame)))return elapsed>15?'The browser is taking a while to start. The agent may be busy with other checks.':'Starting the browser…';
 return r.scheduled_running?'A scheduled run of this check is also in progress on this agent. They run separately.':'';}
if(r.state==='finishing')return 'The result is in. The video, trace and screenshots are being stored.';
return ''}
function total(steps){var of=0;steps.forEach(function(s){if(s.of>of)of=s.of});return of||expect||0}
function stepsHtml(steps,on){return steps.map(function(s){var st=s.state==='running'&&!on?'done':s.state;return '<li class="'+st+'"><span class="sd"></span><span class="sn">'+esc(s.step)+'</span><span class="sm">'+(st==='running'?'running…':ms(s.ms))+'</span>'+(s.error?'<span class="se">'+esc(s.error)+'</span>':'')+'</li>'}).join('')}
function draw(rows,live){var open=0,el=Math.round((Date.now()-t0)/1000);rows.forEach(function(r){var c=card(r),on=isOpen(r);if(on)open++;
c.querySelector('.ln').textContent=r.agent;var st=c.querySelector('.lstate');st.textContent=cancelling[r.job_id]&&on?'Cancelling…':label[r.state];
var cls=r.state==='passed'?'ok':r.state==='failed'||r.state==='expired'?'bad':'wait';st.className='lstate '+cls;c.querySelector('.dot').className='dot '+cls;
var from=t(r.started_at)||t(r.queued_at);c.querySelector('.lel').textContent=on?secs(from?(Date.now()-from)/1000:el):ms(r.duration_ms);
var lv=live&&live[r.job_id];if(lv&&lv.steps&&lv.steps.length)seen[r.job_id]=lv;else if(!lv)lv=seen[r.job_id];
phases(c,r);limit(c,r,on);facts(c,r,lv,on);
c.querySelector('.lnote').textContent=note(r,lv,el);
var body=c.querySelector('.lbody');
if(r.state!=='cancelled'&&lv&&(lv.steps&&lv.steps.length||on&&lv.frame)){body.hidden=false;var ol=c.querySelector('.lsteps');ol.innerHTML=stepsHtml(lv.steps||[],on);
var img=c.querySelector('.lframe');if(on&&lv.frame&&img.dataset.at!==String(lv.frame)){img.dataset.at=lv.frame;img.src='/checks/'+id+'/live-frame?job='+r.job_id+'&t='+lv.frame;img.hidden=false}}
else if(!on&&r.state==='cancelled')body.hidden=true;
var cb=c.querySelector('.lcancel');cb.hidden=!(r.manual&&(r.state==='waiting'||r.state==='running'));cb.disabled=!!cancelling[r.job_id];
var f=c.querySelector('.lact');f.innerHTML=(r.error?'<div class="lerr">'+esc(r.error)+'</div>':'')+(r.uid&&!on?'<a class="btn sm'+(single?' pri':'')+'" href="/runs/'+esc(r.uid)+'">Open the run</a>':'');
});
if(cancelAll){var cancellable=rows.filter(function(r){return r.manual&&(r.state==='waiting'||r.state==='running')}).length;cancelAll.hidden=rows.length<2||!cancellable}
return open}
function t(iso){return iso?Date.parse(iso):null}
function hm(ms){return new Date(ms).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'})}
function secs(s){s=Math.max(0,Math.round(s));return s<60?s+' s':Math.floor(s/60)+' min'+(s%60?' '+(s%60)+' s':'')}
function phases(c,r){var at={q:t(r.queued_at),r:t(r.started_at),s:null,d:t(r.finished_at)};
var cur=r.state==='waiting'?'q':r.state==='running'?'r':r.state==='finishing'?'s':'d';var order=['q','r','s','d'],ci=order.indexOf(cur);
c.querySelectorAll('.lphases li').forEach(function(li,i){var p=li.dataset.p;li.className=i<ci||(p==='d'&&cur==='d')?'done':i===ci?'now':'';
if(p==='d'&&cur==='d')li.classList.add(r.state==='passed'?'ok':r.state==='cancelled'?'off':'bad');
if(p==='d'&&cur==='d')li.querySelector('b').textContent=label[r.state];
var sm=li.querySelector('small');sm.textContent=at[p]?hm(at[p]):p==='s'&&i<ci&&r.state!=='cancelled'&&r.state!=='expired'?'stored':''})}
function limit(c,r,on){var box=c.querySelector('.llimit'),st=t(r.started_at);if(!(on&&r.state==='running'&&st&&r.timeout_s)){box.hidden=true;return}
var took=(Date.now()-st)/1000,f=Math.min(1,took/r.timeout_s);box.hidden=false;box.querySelector('i').style.width=(100*f).toFixed(1)+'%';box.classList.toggle('near',f>0.8);
box.querySelector('.lltext').textContent=secs(took)+' of the '+secs(r.timeout_s)+' time limit'}
function facts(c,r,lv,on){var q=t(r.queued_at),st=t(r.started_at),fin=t(r.finished_at),rows=[];
if(q&&st)rows.push(['Waited for the agent',secs((st-q)/1000)]);else if(q&&r.state==='waiting')rows.push(['Waiting for the agent',secs((Date.now()-q)/1000)]);
if(st)rows.push(['Started',hm(st)]);
var steps=(lv&&lv.steps||[]).filter(function(s){return !s.prep}),of=total(steps);if(steps.length){var done=steps.filter(function(s){return s.state!=='running'}).length,failed=steps.filter(function(s){return s.state==='failed'})[0],run=steps.filter(function(s){return s.state==='running'})[0];
if(run&&on)rows.push(['Step',of?Math.min(steps.length,of)+' of '+(of<steps.length?steps.length:of):String(steps.length)]);else rows.push(['Steps done',of?done+' of '+Math.max(of,done):String(done)]);
if(failed)rows.push(['Failed at',failed.step]);else if(run&&on)rows.push(['Now on',run.step])}
if(r.duration_ms!=null&&!on)rows.push(['Test took',ms(r.duration_ms)]);
if(fin&&st&&!on)rows.push(['Finished',hm(fin)]);
c.querySelector('.lfacts').innerHTML=rows.map(function(x){return '<div><dt>'+esc(x[0])+'</dt><dd>'+esc(x[1])+'</dd></div>'}).join('')}
function say(t){if(banner)banner.textContent=t}
function cancel(ids){ids.forEach(function(j){cancelling[j]=true});say('Cancelling…');
fetch('/checks/'+id+'/live/cancel',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'},credentials:'same-origin',body:'jobs='+ids.join(',')}).then(function(){go(0)}).catch(function(){ids.forEach(function(j){delete cancelling[j]});say('Could not cancel. Try again.')})}
if(cancelAll)cancelAll.addEventListener('click',function(){cancel(Object.keys(cards).map(Number))});
function finish(rows){stopped=true;
var uids=rows.filter(function(r){return r.uid&&(r.state==='passed'||r.state==='failed')});
var n={passed:0,failed:0,cancelled:0,expired:0};rows.forEach(function(r){if(n[r.state]!==undefined)n[r.state]++});
if(single&&uids.length){say('Finished. Opening the run…');setTimeout(function(){location.href='/runs/'+uids[0].uid},600);return}
var parts=[];if(n.passed)parts.push(n.passed+' passed');if(n.failed)parts.push(n.failed+' failed');if(n.cancelled)parts.push(n.cancelled+' cancelled');if(n.expired)parts.push(n.expired+' did not report back');
say((single&&n.cancelled?'Cancelled.':'Finished: '+parts.join(', ')+'.')+(uids.length?' Open a run below.':'')+' You can go back to the check.')}
function go(delay){clearTimeout(timer);if(stopped)return;timer=setTimeout(poll,delay)}
function poll(){if(stopped||busy)return;busy=true;
fetch('/checks/'+id+'/live-data?jobs='+jobs,{headers:{Accept:'application/json'},credentials:'same-origin',cache:'no-store'}).then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json()}).then(function(j){
busy=false;fails=0;if(j.expect)expect=j.expect;var open=draw(j.runs,j.live);
if(open){var el=(Date.now()-t0)/1000;
 say(el>180?'Still going after three minutes. The test keeps running until it ends or its time limit; you can cancel it above.':browser?'Running in a real browser. This updates every second.':root.dataset.type==='api'?'Running the requests one by one. This updates every second.':'Waiting for the result. This updates every second.');
 go(el<15?500:el<180?1000:2500)}
else finish(j.runs)
}).catch(function(e){busy=false;fails++;if(window.console)console.error('live view:',e);if(fails>=3)say('Lost contact with the control plane. Still trying…');go(Math.min(5000,1000*fails))})}
document.addEventListener('visibilitychange',function(){if(!document.hidden&&!stopped)go(0)});
poll();})();`;

export function livePage(
  u: User,
  d: { check: Pick<CheckRow, 'id' | 'name' | 'type'>; jobs: number[]; offline: string[] },
) {
  const c = d.check;
  return layout(
    `Testing ${c.name}`,
    u,
    '/checks',
    html`
    <div class="head"><div><div class="sub"><a href="/checks/${c.id}">${c.name}</a> / on-demand test</div><h1>Testing ${c.name}</h1>
      <div class="sub">An on-demand test. It does not count toward alerts or availability.</div></div>
      <div class="right"><a class="btn" href="/checks/${c.id}">Back to the check</a></div></div>
    ${
      d.jobs.length
        ? html`<div class="livebarrow"><div id="livebanner" class="livebar" role="status" aria-live="polite">Starting…</div><button type="button" id="livecancelall" class="btn" hidden>Cancel all</button></div>
      <div id="live" class="livegrid" data-check="${c.id}" data-type="${c.type}" data-jobs="${d.jobs.join(',')}" data-offline="${JSON.stringify(d.offline)}"></div>`
        : html`<div class="card empty"><b>Nothing was started</b>No agent is assigned to this check, or none can run it (browser checks need an agent with a browser). <a href="/checks/${c.id}/edit">Edit the check</a>.</div>`
    }
    <style>
      .livebarrow{display:flex;gap:10px;align-items:stretch;margin:0 0 14px}.livebarrow .livebar{margin:0;flex:1;min-width:0}
      .livebar{margin:0 0 14px;padding:10px 14px;border:1px solid var(--line);border-radius:10px;background:var(--panel);color:var(--ink2,inherit);font-size:14px}
      .livegrid{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));align-items:start}
      .livecard{border:1px solid var(--line);border-radius:12px;background:var(--panel);padding:14px 16px;display:grid;gap:10px;min-width:0}
      .lh{display:grid;grid-template-columns:auto 1fr auto auto;gap:4px 10px;align-items:center}
      .lh .ln{min-width:0;overflow-wrap:anywhere}.lstate{font-size:13px}.lstate.ok{color:var(--ok)}.lstate.bad{color:var(--bad)}.lstate.wait{color:var(--mut)}
      .lel{font-variant-numeric:tabular-nums;color:var(--mut);font-size:13px;min-width:3.5ch;text-align:right}
      .lnote:empty,.lfoot:empty{display:none}.lbody{display:grid;gap:12px}.lbody[hidden]{display:none}
      .lframe{width:100%;height:auto;border:1px solid var(--line);border-radius:8px;display:block;background:var(--bg)}
      .lsteps{list-style:none;margin:0;padding:0;display:grid;gap:6px}
      .lsteps li{display:grid;grid-template-columns:14px 1fr auto;gap:8px;align-items:center;font-size:13.5px}
      .lsteps .sn{min-width:0;overflow-wrap:anywhere}.lsteps .sm{color:var(--mut);font-variant-numeric:tabular-nums}
      .lsteps .sd{width:8px;height:8px;border-radius:50%;background:var(--ok)}.lsteps li.running .sd{background:var(--warn,#d9a21b);animation:runpulse 1.1s ease-in-out infinite}
      .lphases{list-style:none;margin:2px 0 0;padding:0;display:grid;grid-template-columns:repeat(4,1fr);gap:0;counter-reset:ph}
      .lphases li{position:relative;display:grid;justify-items:center;gap:2px;text-align:center;font-size:12px;color:var(--mut);padding-top:2px}
      .lphases li::before{content:'';position:absolute;top:8px;left:calc(-50% + 9px);right:calc(50% + 9px);height:2px;background:var(--line2)}
      .lphases li:first-child::before{display:none}.lphases li.done::before,.lphases li.now::before{background:var(--acc)}
      .lphases i{width:14px;height:14px;border-radius:50%;border:2px solid var(--line2);background:var(--panel);box-sizing:border-box;z-index:1}
      .lphases li.done i{background:var(--acc);border-color:var(--acc)}
      .lphases li.now i{border-color:var(--acc);box-shadow:0 0 0 4px color-mix(in oklab,var(--acc) 22%,transparent);animation:runpulse 1.2s ease-in-out infinite}
      .lphases li.done b,.lphases li.now b{color:var(--ink)}.lphases b{font-weight:600}.lphases small{font-variant-numeric:tabular-nums;font-size:11px;min-height:1.2em}
      .lphases li.ok i{background:var(--ok);border-color:var(--ok)}.lphases li.ok b{color:var(--ok)}
      .lphases li.bad i{background:var(--bad);border-color:var(--bad)}.lphases li.bad b{color:var(--bad)}
      .lphases li.off i{background:var(--mut);border-color:var(--mut)}
      .llimit{display:grid;grid-template-columns:1fr auto;gap:10px;align-items:center;font-size:12.5px;color:var(--mut)}.llimit[hidden]{display:none}
      .llbar{height:6px;border-radius:3px;background:var(--sub);overflow:hidden;border:1px solid var(--line)}.llbar i{display:block;height:100%;background:var(--acc);transition:width .9s linear}
      .llimit.near .llbar i{background:var(--warn,#d9a21b)}.lltext{font-variant-numeric:tabular-nums}
      .lfacts{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px 14px;margin:0}.lfacts:empty{display:none}
      .lfacts div{min-width:0}.lfacts dt{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--mut)}.lfacts dd{margin:1px 0 0;font-size:13.5px;font-weight:600;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
      .lsteps li.failed .sd{background:var(--bad)}.lsteps li.failed .sn{color:var(--bad)}
      .lsteps .se{grid-column:2/-1;color:var(--bad);font-size:12.5px;overflow-wrap:anywhere;margin-top:-2px}
      .lfoot{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.lact{display:contents}.lcancel[hidden]{display:none}.lerr{flex-basis:100%;color:var(--bad);font-size:13px;overflow-wrap:anywhere}
    </style>
    <script>${raw(SCRIPT)}</script>`,
  );
}

// How many steps the check usually has: those of its latest passed run in the last 30 days, so a
// browser run (whose test does not say) can show "step 3 of 7". An API check's agent says it itself.
async function expectedSteps(db: Db, check: string, org: string): Promise<number | null> {
  const r = await db.query(
    `SELECT count(*)::int AS n FROM run_steps WHERE step <> 'TOTAL' AND run_uid = (
       SELECT uid FROM runs WHERE check_id = $1 AND org_id = $2 AND status = 'passed' AND ts > now() - interval '30 days'
       ORDER BY ts DESC LIMIT 1)`,
    [check, org],
  );
  const n = Number(r.rows[0]?.n ?? 0);
  return n > 0 ? n : null;
}

export function registerLive(
  ui: FastifyInstance,
  db: Db,
  page: (reply: FastifyReply, body: string) => FastifyReply,
): void {
  const U = (req: FastifyRequest): User => req.user!;
  const check = async (req: FastifyRequest) => {
    const id = param(req, 'id');
    return isUuid(id)
      ? (
          await db.query('SELECT id, name, type FROM checks WHERE id = $1 AND org_id = $2', [
            id,
            U(req).orgId,
          ])
        ).rows[0]
      : undefined;
  };

  ui.get('/checks/:id/live', async (req, reply) => {
    const c = await check(req);
    if (!c) return reply.code(404).send('Check not found');
    const jobs = jobIds((req.query as Input).jobs);
    const progress = await runProgress(db, U(req).orgId, jobs);
    const offline = (
      await db.query(
        `SELECT a.name FROM jobs j JOIN agents a ON a.id = j.agent_id WHERE j.id = ANY($1::bigint[]) AND NOT (a.enabled AND a.last_seen > now() - interval '90 seconds')`,
        [jobs],
      )
    ).rows.map((r) => r.name as string);
    return page(
      reply,
      livePage(U(req), { check: c, jobs: progress.map((p) => p.job_id), offline }),
    );
  });

  // Where each run stands, and for runs with a live view its steps and when the latest picture was
  // taken.
  ui.get('/checks/:id/live-data', async (req, reply) => {
    const c = await check(req);
    if (!c) return reply.code(404).send({ error: 'not found' });
    const jobs = jobIds((req.query as Input).jobs);
    const runs = await runProgress(db, U(req).orgId, jobs);
    // the page being open is what makes the agent stream a scheduled run: say so (the agent asks again every few seconds)
    if (jobs.length) {
      const seen = await db.query(
        `UPDATE jobs j SET watched_at = now() FROM (SELECT id, watched_at AS was FROM jobs WHERE id = ANY($1::bigint[]) FOR UPDATE) o
         WHERE j.id = o.id AND j.check_id = $2 AND j.status = 'leased' AND NOT j.manual
         RETURNING j.id, j.agent_id, (o.was IS NULL OR o.was < now() - interval '10 seconds') AS fresh`,
        [jobs, c.id],
      );
      // someone has just opened the run: its agent starts showing it now instead of at its next look
      for (const r of seen.rows)
        if (r.fresh && r.agent_id)
          await hint(db, { agent: r.agent_id as string }, { t: 'watch', job: Number(r.id) });
    }
    const live: Record<number, { steps: unknown; frame: number | null }> = {};
    for (const r of (
      await db.query(
        `SELECT l.job_id, l.steps, (extract(epoch FROM f.at) * 1000)::bigint AS frame FROM job_live l JOIN jobs j ON j.id = l.job_id
         LEFT JOIN live_frames f ON f.key = 'job:' || l.job_id AND f.org_id = l.org_id
       WHERE l.job_id = ANY($1::bigint[]) AND j.check_id = $2 AND l.org_id = $3`,
        [jobs, c.id, U(req).orgId],
      )
    ).rows)
      live[Number(r.job_id)] = { steps: r.steps, frame: r.frame === null ? null : Number(r.frame) };
    return reply
      .header('cache-control', 'no-store')
      .send({ runs, live, expect: await expectedSteps(db, c.id, U(req).orgId) });
  });

  // When the next scheduled run is due and which scheduled runs are going now (the check page's countdown).
  ui.get('/checks/:id/schedule', async (req, reply) => {
    const id = param(req, 'id');
    const s = isUuid(id) ? await scheduleOf(db, U(req).orgId, id) : null;
    if (!s) return reply.code(404).send({ error: 'not found' });
    return reply.header('cache-control', 'no-store').send({ ...s, now: new Date().toISOString() });
  });

  ui.get('/checks/:id/live-frame', async (req, reply) => {
    const c = await check(req);
    if (!c) return reply.code(404).send('not found');
    const job = Number((req.query as Input).job);
    const row = Number.isInteger(job)
      ? (
          await db.query(
            `SELECT f.frame FROM live_frames f JOIN jobs j ON f.key = 'job:' || j.id WHERE j.id = $1 AND j.check_id = $2 AND f.org_id = $3`,
            [job, c.id, U(req).orgId],
          )
        ).rows[0]
      : undefined;
    if (!row) return reply.code(404).send('no picture yet');
    return reply
      .header('content-type', 'image/jpeg')
      .header('cache-control', 'no-store')
      .send(row.frame);
  });
}
