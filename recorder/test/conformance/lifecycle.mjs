// One case through the whole life of a step: record, inspect what was generated, ◎ count what each target finds, ▶ run each step, ▶▶ run from the middle and
// from the top, save, deploy, and (in conformance.mjs) execute on the agent and read the evidence. A case is a plain object:
//
//   { id, area, url: (env) => string,
//     record: async (r, env) => {},            what a person does (r is the recorder; see harness.mjs), OR
//     steps:  (env) => [...],                  steps written by hand in the editor (waits, captures, groups, retries, ...)
//     finish: (steps, env) => steps,           optional: add what a person adds in the editor after recording (checks, time limits, groups)
//     expect: { actions: [...], first: { 1: /regex/ } },  what the recorder must have produced
//     fallbackOk, allowAmbiguous, maxWaitMs,   what the run may do
//     agent: { env, config },                  what the deployed run is given
//     expectFail: /regex/,                     the deployed run must fail like this and leave evidence }
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cp, Session, sleep, startRecorder, saveAndDeploy, tmp } from './harness.mjs';

const HIDDEN_OK = new Set(['check', 'uncheck', 'assertChecked', 'assertUnchecked', 'upload']);
// steps whose target is expected NOT to be on the page (or not visible), so counting it at the moment before the step says nothing is wrong
const GONE = new Set(['assertHidden', 'waitHidden']);
const SYNTAX = /^(role|text|label|placeholder|testid|css|xpath)=[\s\S]+$/;
const FRAME = /^frame=\S[\s\S]*$/; // "frame=iframe[name=pay] >>> role=button[name=Pay]": a frame, then the target inside it
const first = (e) => String(e?.message ?? e).split('\n').slice(0, 3).join(' | ').slice(0, 400);

const stage = async (res, name, fn) => {
  try {
    const note = await fn();
    res.stages[name] = 'ok';
    if (note) res.notes.push(`${name}: ${note}`);
    return true;
  } catch (e) {
    res.stages[name] = `FAIL ${first(e)}`;
    return false;
  }
};

export async function lifecycle(c, env, browser, repo) {
  const res = { id: c.id, area: c.area, stages: {}, notes: [], steps: [], used: {}, url: c.url(env) };

  // 1. record: a person drives the page (or the steps are written by hand), and the recorder says what they did
  const ok1 = await stage(res, 'record', async () => {
    if (c.steps) {
      res.steps = c.steps(env);
    } else if (c.recordSession) {
      // recorded through the real session, the way the app does it: the person's mouse and keyboard in the picture, then Finish
      const rs = await Session.start(res.url, { env: c.sessionEnv });
      try {
        await c.recordSession(rs, env);
        if (!rs.stopped) await rs.flush();
        res.steps = rs.recorded;
      } finally {
        await rs.stop();
      }
    } else {
      const r = await startRecorder(browser, c.viewport ? { viewport: c.viewport } : undefined);
      try {
        await r.goto(res.url);
        await c.record(r, env);
        await r.settle();
        res.steps = [...r.steps];
      } finally {
        await r.close();
      }
    }
    if (c.finish) res.steps = c.finish(res.steps, env);
    if (c.expect?.actions) {
      const got = res.steps.map((s) => s.action);
      let k = 0;
      for (const a of got) if (a === c.expect.actions[k]) k++;
      assert.equal(k, c.expect.actions.length, `the recorder should have produced ${c.expect.actions.join(', ')}; it produced ${got.join(', ')}`);
    }
    assert.ok(res.steps.length > 0, 'nothing was recorded');
  });
  if (!ok1) return res;
  const steps = res.steps;

  // 2. inspect the generated targets without a browser
  await stage(res, 'selectors', async () => {
    steps.forEach((s, i) => {
      for (const field of ['targets', 'via', 'to']) {
        const list = s[field] ?? [];
        assert.equal(new Set(list).size, list.length, `step ${i + 1}: ${field} has duplicates: ${list}`);
        for (const t of list) {
          const parts = t.replace(/\s*>>\s*nth=\d+$/, '').split(/\s+>>>\s+/);
          for (const f of parts.slice(0, -1)) assert.match(f, FRAME, `step ${i + 1}: ${t} has a frame the runner cannot read`);
          const base = parts[parts.length - 1];
          assert.match(base, SYNTAX, `step ${i + 1}: ${t} is not a target the runner reads`);
        }
      }
      const t = s.targets ?? [];
      const semantic = t.some((x) => !/^css=/.test(x));
      if (semantic) assert.ok(t.every((x) => !/^css=/.test(x) || x.length <= 76), `step ${i + 1}: a long structural path is kept beside a semantic target: ${t}`);
      const want = c.expect?.first?.[i];
      if (want) assert.match(t[0] ?? '', want, `step ${i + 1}: first target ${t[0]}`);
    });
  });

  // 3-5. in a real session: ◎ each step's targets, ▶ it, then ▶▶ from the middle and from the top
  let session;
  const ok3 = await stage(res, 'probe+run', async () => {
    // the session runs in the tests folder, as it does on an agent, so the files a step names are found beside it
    const cwd = tmp('conf-cwd-');
    for (const [f, body] of Object.entries(c.files ?? {})) {
      fs.mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true });
      fs.writeFileSync(path.join(cwd, f), body);
    }
    session = await Session.start(res.url, { cwd, env: c.sessionEnv });
    const first = await session.run(steps, { fresh: true, to: 0 });
    assert.ok(first.ok, `the opening step failed: ${first.error}`);
    const lines = [];
    for (let i = 1; i < steps.length; i++) {
      const s = steps[i];
      // a step that is meant to find nothing (optional, dismiss-if-present, a failing step) is not held to finding one thing
      const mayFindNothing = s.optional || s.action === 'dismissIfPresent' || c.allowFail;
      if (s.targets?.length && !c.expect?.noProbe && !GONE.has(s.action) && !mayFindNothing) {
        // ◎ looks at the page as it is this instant, so a person presses it again once the page has drawn itself
        let rows = await session.probe(s.targets, { hidden: HIDDEN_OK.has(s.action) });
        for (let k = 0; k < 20 && !(rows[0]?.visible || (HIDDEN_OK.has(s.action) && rows[0]?.matches)); k++) {
          await sleep(300);
          rows = await session.probe(s.targets, { hidden: HIDDEN_OK.has(s.action) });
        }
        const row = rows[0];
        assert.ok(row, `step ${i + 1}: ◎ returned nothing`);
        assert.ok(!row.error, `step ${i + 1}: ◎ says ${s.targets[0]} cannot be read: ${row.error}`);
        const n = row.visible || (HIDDEN_OK.has(s.action) ? row.matches : 0);
        if (!(c.allowAmbiguous || c.fallbackOk)) assert.equal(n, 1, `step ${i + 1}: ◎ says ${s.targets[0]} finds ${row.visible} visible (${row.matches} in all)`);
        lines.push(`${i + 1}:${row.visible}${row.of ? `/${row.of}` : ''}`);
      }
      const r = await session.run(steps, { from: i, to: i });
      if (c.allowFail && !r.ok) { c.expectFail && assert.match(r.error ?? '', c.expectFail, '▶ failed, but not like the deployed run'); return 'the step fails, as it should'; }
      assert.ok(r.ok, `step ${i + 1} (${s.action} ${s.targets?.[0] ?? s.value ?? ''}) ▶ failed: ${r.error}`);
      const got = r.steps[i];
      if (got?.used !== undefined) {
        res.used[i] = { used: got.used, index: got.index, waited: got.waited };
        if (got.index > 0 && !c.fallbackOk) throw new Error(`step ${i + 1}: ▶ used target ${got.index + 1} (${got.used}), not the first (${s.targets[0]})`);
        if (c.maxWaitMs !== undefined && got.waited > c.maxWaitMs) throw new Error(`step ${i + 1}: waited ${got.waited} ms for its target (limit ${c.maxWaitMs})`);
      }
    }
    return lines.length ? `◎ visible counts ${lines.join(' ')}` : undefined;
  });
  if (ok3) {
    await stage(res, 'run-from', async () => {
      const all = await session.run(steps, { fresh: true });
      // a case that is meant to fail fails the same way from the top, and from the middle
      if (c.allowFail) {
        assert.ok(!all.ok, '▶▶ from the top should have failed');
        if (c.expectFail) assert.match(all.error ?? '', c.expectFail, '▶▶ failed, but not like the deployed run');
        return;
      }
      assert.ok(all.ok, `▶▶ from the top (clean browser) failed: ${all.error}`);
      if (steps.length > 2) {
        const k = Math.floor(steps.length / 2);
        const pre = await session.run(steps, { fresh: true, to: k - 1 });
        assert.ok(pre.ok, `the steps before ${k + 1} failed: ${pre.error}`);
        const rest = await session.run(steps, { from: k });
        assert.ok(rest.ok, `▶▶ from step ${k + 1} failed: ${rest.error}`);
      }
    });
  }
  await session?.stop();

  // 6. save: what the editor sends is what the control plane stores, and nothing the recorder produced is lost on the way
  await stage(res, 'save', async () => {
    const wire = JSON.parse(JSON.stringify(steps));
    const clean = cp.validateSteps(wire);
    assert.equal(clean.length, steps.length, 'a step was dropped on save');
    clean.forEach((s, i) => {
      for (const f of ['action', 'targets', 'via', 'to', 'value', 'timeout', 'retries', 'optional', 'shot', 'group']) {
        const was = steps[i][f];
        if (was === undefined || was === '' || (Array.isArray(was) && !was.length) || was === false || was === 0) continue;
        assert.deepEqual(s[f], was, `step ${i + 1}: ${f} did not survive saving (${JSON.stringify(was)} became ${JSON.stringify(s[f])})`);
      }
    });
    assert.deepEqual(cp.validateSteps(JSON.parse(JSON.stringify(clean))), clean, 'saving twice changes the steps');
    res.saved = await saveAndDeploy(repo, c.id, steps, c.files);
  });
  return res;
}

/** What the agent reported for a case, against what the session saw. */
export function evidence(c, res, got, env) {
  const problems = [];
  const bad = (m) => problems.push(m);
  if (!got) return ['the agent did not report on this case'];
  if (c.expectFail) {
    if (got.status !== 'failed') bad(`the run should have failed, and ${got.status}`);
    else if (!c.expectFail.test(got.error)) bad(`it failed, but with: ${got.error}`);
    if (!(got.files ?? []).some((f) => /\.(png|zip|webm)$/.test(f))) bad('a failed run left no screenshot or trace');
    return problems;
  }
  if (got.status !== 'passed') {
    // the step the run was on when it failed, so a failure that comes and goes (a slow machine) says where
    const last = Array.isArray(got.steps) ? got.steps.slice(-2).map((x) => x?.step ?? x?.name ?? JSON.stringify(x)).join(' → ') : '';
    bad(`the deployed run ${got.status}: ${got.error}${last ? ` (last steps: ${last})` : ''}`);
  }
  const data = typeof got.data === 'string' ? JSON.parse(got.data) : (got.data ?? {});
  const picked = data.selectors ?? [];
  const targeted = res.saved?.filter((s) => s.targets?.length) ?? [];
  if (got.status === 'passed') {
    if (picked.length < targeted.filter((s) => !/^(dismissIfPresent|waitMs|assertHidden|waitHidden)$/.test(s.action) && !s.optional).length) bad(`the run reported the target used for ${picked.length} of ${targeted.length} steps`);
    // the deployed run finds each element by the same target ▶ used
    for (const [i, u] of Object.entries(res.used)) {
      const p = picked.find((x) => new RegExp(`^${String((Number(i) + 1) * 10).padStart(4, '0')} `).test(x.step));
      if (p && p.index !== u.index && !c.fallbackOk) bad(`step ${Number(i) + 1}: ▶ used target ${u.index + 1}, the deployed run target ${p.index + 1}`);
    }
    const groups = new Set((res.saved ?? []).map((s) => s.group).filter(Boolean));
    for (const g of groups) if (!(data.groups ?? []).some((x) => x.group === g)) bad(`group ${g} was not reported`);
    if (Object.keys(got.steps ?? {}).length < (res.saved ?? []).length) bad(`${Object.keys(got.steps ?? {}).length} step timings for ${(res.saved ?? []).length} steps`);
    if ((data.fallbacks ?? []).length && !c.fallbackOk) bad(`the run used a fallback: ${JSON.stringify(data.fallbacks[0])}`);
  }
  if (c.evidence) {
    try {
      c.evidence(got, data, res, env);
    } catch (e) {
      bad(first(e));
    }
  }
  return problems;
}
