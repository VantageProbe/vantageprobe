/* eslint-disable @typescript-eslint/no-explicit-any */
import { esc, html, layout, raw, when, APP_NAME, headCommon, logoMark } from './views';
import type { Raw } from './views';
import type { ApiTokenRow, OrgRow, RoleRow, UserRow } from './dbtypes';
import type { User } from './auth';
import { can, canGrant } from './permissions';
import type { StorageReport } from './storage';
import { settingsTabs, settingsTabsFor, type SettingsTab } from './pages.kit';

const authShell = (
  title: string,
  inner: string,
) => `<!doctype html><html lang="en"><head>${headCommon(`${title} · ${APP_NAME}`)}
<style>body{min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(1200px 500px at 50% -10%,color-mix(in oklab,var(--acc) 7%,transparent),transparent 70%),var(--bg)}
.auth{width:min(380px,100%);padding:0;margin:0;max-width:none;animation:rise .3s var(--ease) both}.auth .tile{width:36px;height:36px;border-radius:10px;margin-bottom:22px}.auth .tile svg{width:19px;height:19px}
.auth h1{margin:0 0 4px;font-size:21px}.auth .lead{color:var(--mut);margin:0 0 22px;font-size:14px}.auth .card{padding:22px;margin:0;box-shadow:0 1px 2px rgb(10 12 24/.04),0 12px 32px -16px rgb(10 12 24/.14)}
.auth label:first-of-type{margin-top:0}.auth input{max-width:none;height:36px}.auth button.pri{width:100%;justify-content:center;height:36px;margin-top:20px}.auth .alt{margin:16px 0 0;text-align:center;font-size:13px}</style></head><body>
<main class="auth" id="main"><span class="tile">${logoMark(20)}</span>${inner}</main></body></html>`;

let ssoLabel = '';
/** The text of the single-sign-on button on the sign-in form, or '' when there is none. Set once when the routes are registered. */
export const setSsoLabel = (label: string) => {
  ssoLabel = label;
};
export function loginPage(
  error = '',
  next = '',
  notice = '',
  forgot = false,
  sso = ssoLabel,
): string {
  return authShell(
    'Sign in',
    `<h1>Sign in to ${esc(APP_NAME)}</h1><p class="lead">Your team's synthetic monitoring.</p><div class="card">
${error ? `<div class="err" role="alert">${esc(error)}</div>` : ''}${notice ? `<div class="note" role="status">${esc(notice)}</div>` : ''}
<form method="post" action="/login"><label for="u">Username</label><input id="u" name="username" type="text" autocomplete="username" autofocus required>
<label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required>
<input type="hidden" name="next" value="${esc(next)}"><button class="pri" type="submit">Sign in</button></form>${sso ? `<p class="alt"><a class="btn" style="width:100%;justify-content:center" href="/login/oidc${next ? `?next=${encodeURIComponent(next)}` : ''}">${esc(sso)}</a></p>` : ''}${forgot ? '<p class="alt"><a class="lnk" href="/forgot">Forgot your password?</a></p>' : ''}</div>`,
  );
}

export function totpPage(challenge: string, error = ''): string {
  return authShell(
    'Two-factor sign-in',
    `<h1>Two-factor sign-in</h1><p class="lead">Enter the 6-digit code from your authenticator app, or one of your recovery codes.</p><div class="card">
${error ? `<div class="err" role="alert">${esc(error)}</div>` : ''}
<form method="post" action="/login/2fa"><label for="c">Code</label><input id="c" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" autofocus required>
<input type="hidden" name="challenge" value="${esc(challenge)}"><button class="pri" type="submit">Verify</button></form><p class="alt"><a class="lnk" href="/login">Start over</a></p></div>`,
  );
}

/** A member of the team: the user, their role here and the groups they are limited to. */
export type MemberRow = Pick<
  UserRow,
  'id' | 'username' | 'email' | 'disabled' | 'last_login' | 'superadmin'
> & { role: string; groups: string | null };

/** A user of the site, with the teams they belong to (site administrators only). */
export type SiteUserRow = Pick<
  UserRow,
  'id' | 'username' | 'superadmin' | 'disabled' | 'last_login' | 'totp_enabled'
> & { memberships: string | null };

/** A team of the site, with what it holds (site administrators only). */
export type SiteTeamRow = Pick<OrgRow, 'slug' | 'name' | 'created_at'> & {
  checks: number;
  agents: number;
  members: number;
};

export interface SettingsData {
  totp?: { enabled: boolean; pending?: { secret: string; uri: string }; ready: boolean };
  storage?: StorageReport;
  retention?: {
    runs: number;
    evidence: number;
    passed: number;
    rollups: number;
    rollupsDaily: number;
  };
  myEmail?: string | null;
  roles: Pick<RoleRow, 'slug' | 'name' | 'permissions' | 'builtin'>[];
  members: MemberRow[];
  tokens: Pick<ApiTokenRow, 'id' | 'name' | 'role' | 'created_by' | 'created_at' | 'last_used'>[];
  all: SiteUserRow[];
  orgs: SiteTeamRow[];
  ok: string;
  err: string;
  tab?: string;
}

export function settingsPage(u: User, d: SettingsData): string {
  const solo = !u.groups; // a member limited to some groups only sees their own account here
  const editPeople = can(u, 'members.edit') && solo,
    viewPeople = can(u, 'members.view') && solo;
  const roleName = (slug: string) => d.roles.find((r) => r.slug === slug)?.name ?? slug;
  const roleSel = (name: string, cur = 'viewer') =>
    html`<select name="${name}" aria-label="Role" style="width:auto">${d.roles.filter((r) => canGrant(u, r.permissions) || r.slug === cur).map((r) => html`<option value="${r.slug}" ${cur === r.slug ? raw('selected') : ''}>${r.name}</option>`)}</select>`;
  const tokenSel = html`<select name="role" aria-label="Access" style="width:auto"><option value="viewer">viewer (read only)</option>${u.perms.has('*') ? html`<option value="admin" selected>admin (full access)</option>` : ''}</select>`;
  const flash: Raw = d.ok
    ? html`<div class="note" role="status">${d.ok}</div>`
    : d.err
      ? html`<div class="err" role="alert">${d.err}</div>`
      : raw('');
  const members = !viewPeople
    ? raw('')
    : html`<div class="card" id="people"><h2>People in ${u.orgName}</h2>
    <p class="mut">What each person can see and change follows their role. ${can(u, 'members.view') ? html`<a href="/settings/roles">Manage roles</a>` : ''}</p>
    <table><thead><tr><th>Username</th><th>Email</th><th>Role</th>${editPeople ? html`<th>Groups</th>` : ''}<th>Last sign-in</th>${editPeople ? html`<th>Password</th><th><span class="sr">Actions</span></th>` : ''}</tr></thead><tbody>
    ${d.members.map(
      (
        m,
      ) => html`<tr><td>${m.username}${m.superadmin ? html` <span class="chip">site admin</span>` : ''}${m.disabled ? html` <span class="chip">disabled</span>` : ''}</td><td class="mut">${m.email ?? ''}</td>
      <td>${editPeople ? html`<form method="post" action="/settings/members/${m.id}/role" class="inl">${roleSel('role', m.role)} <button class="sm">Save</button></form>` : roleName(m.role)}</td>
      ${editPeople ? html`<td><form method="post" action="/settings/members/${m.id}/groups" class="inl"><input type="text" name="groups" value="${m.groups ?? ''}" placeholder="all groups" aria-label="Groups for ${m.username}" style="width:150px" title="Limit this person to these groups of checks (comma separated). Empty = everything their role allows."> <button class="sm">Save</button></form></td>` : ''}
      <td>${m.last_login ? when(m.last_login) : html`<span class="mut">never</span>`}</td>
      ${
        editPeople
          ? html`<td><div class="inl"><form method="post" action="/settings/users/${m.id}/password" class="inl"><input type="password" name="password" placeholder="New password" autocomplete="new-password" style="width:150px"> <button class="sm">Set</button></form>
        <form method="post" action="/settings/members/${m.id}/invite"><button class="sm" title="Email a one-time link, or show it to you if email is not set up">${m.last_login ? 'Send reset link' : 'Send invite'}</button></form></div></td>
      <td><form method="post" action="/settings/members/${m.id}/remove"><button class="sm dng">Remove</button></form></td>`
          : ''
      }</tr>`,
    )}
    ${d.members.length ? '' : html`<tr><td colspan="7" class="mut">No one belongs to this team yet. Add people below.</td></tr>`}
    </tbody></table></div>
    ${
      editPeople
        ? html`<div class="card"><h2>Add people</h2><div class="grid2">
      <form method="post" action="/settings/members/add"><h3>Add an existing person</h3><label>Username<input type="text" name="username" required></label> <label>Role ${roleSel('role')}</label> <button class="pri">Add to team</button></form>
      <form method="post" action="/settings/members/create"><h3>Create an account</h3><label>Username<input type="text" name="username" required autocomplete="off"></label>
        <label>Email <small>(optional; used to send the invite and password resets)</small><input type="text" name="email" autocomplete="off"></label>
        <label>Password <small>(leave empty to let them choose through a link)</small><input type="password" name="password" autocomplete="new-password"></label><p class="mut" style="margin:4px 0">At least 10 characters with letters and a digit.</p>
        <label>Role ${roleSel('role')}</label> <button class="pri">Create account</button></form></div></div>`
        : ''
    }`;
  const tokens = editPeople
    ? html`<div class="card" id="tokens"><h2>API tokens for ${u.orgName}</h2>
    <p class="mut">For scripts and CI: list and edit checks, trigger runs, read results and deploy tests code through <span class="mono">/api/v1/org</span>. A token only reaches this team. Viewer tokens can read but not change.</p>
    ${
      d.tokens.length
        ? html`<table><thead><tr><th>Name</th><th>Access</th><th>Created</th><th>Last used</th><th><span class="sr">Actions</span></th></tr></thead><tbody>
      ${d.tokens.map(
        (
          t,
        ) => html`<tr><td>${t.name}</td><td>${t.role}</td><td>${when(t.created_at)} <span class="mut">by ${t.created_by}</span></td><td>${t.last_used ? when(t.last_used) : html`<span class="mut">never</span>`}</td>
        <td><form method="post" action="/settings/tokens/${t.id}/delete"><button class="sm dng">Revoke</button></form></td></tr>`,
      )}</tbody></table>`
        : html`<p class="mut">No tokens yet.</p>`
    }
    <form method="post" action="/settings/tokens" class="inl" style="margin-top:12px"><input type="text" name="name" placeholder="Token name, e.g. ci-deploy" required style="width:240px"> ${can(u, 'tokens.edit') ? html`${tokenSel} <button class="pri">Create token</button>` : ''}</form></div>`
    : raw('');
  const bytes = (n: number) =>
    n >= 1024 ** 3
      ? `${(n / 1024 ** 3).toFixed(1)} GB`
      : n >= 10 * 1024 ** 2
        ? `${Math.round(n / 1024 ** 2)} MB`
        : n >= 1024 ** 2
          ? `${(n / 1024 ** 2).toFixed(1)} MB`
          : n >= 1024
            ? `${Math.round(n / 1024)} KB`
            : n > 0
              ? `${n} B`
              : '0 MB';
  const st = d.storage,
    rt = d.retention;
  const storage =
    st && rt
      ? html`<div class="card" id="storage"><h2>Storage</h2>
    <p class="mut">Raw runs are kept ${rt.runs} days, then only rollups remain: hourly for ${rt.rollups} days and daily for ${rt.rollupsDaily}. Evidence (videos, traces, screenshots) of failed runs is kept ${rt.evidence} days, and of passing runs ${rt.passed} day${rt.passed === 1 ? '' : 's'}${st.capBytes ? `; the oldest goes first once it passes ${bytes(st.capBytes)}` : ''}. Change these with <span class="mono">RUN_RETENTION_DAYS</span>, <span class="mono">ARTIFACT_RETENTION_DAYS</span>, <span class="mono">ARTIFACT_KEEP_PASSED_DAYS</span>, <span class="mono">ARTIFACT_MAX_GB</span>, <span class="mono">ROLLUP_RETENTION_DAYS</span> and <span class="mono">ROLLUP_DAILY_RETENTION_DAYS</span>.</p>
    ${st.warnings.map((w) => html`<p class="note-warn">${w}</p>`)}
    <table><tbody>
      <tr><td>Runs stored for ${u.orgName}</td><td>${st.runs.toLocaleString('en-US')}${st.oldestRun ? html` <span class="mut">since ${when(st.oldestRun)}</span>` : ''}</td></tr>
      <tr><td>Runs per day (last 24 h)</td><td>${st.avgRunsPerDay.toLocaleString('en-US')} <span class="mut">across ${st.checks} check${st.checks === 1 ? '' : 's'}</span></td></tr>
      <tr><td>Hourly rollups</td><td>${st.rollups.toLocaleString('en-US')}${st.oldestRollup ? html` <span class="mut">since ${when(st.oldestRollup)}</span>` : ''}</td></tr>
      ${
        st.teamEvidenceBytes !== null
          ? html`<tr><td>Evidence of ${u.orgName}</td><td>${bytes(st.teamEvidenceBytes)}${st.teamQuotaGb ? html` <span class="mut">of ${st.teamQuotaGb} GB (${Math.round((100 * st.teamEvidenceBytes) / (st.teamQuotaGb * 1024 ** 3))}%)</span>` : html` <span class="mut">no quota</span>`}</td></tr>`
          : ''
      }
      ${
        st.evidenceBytes !== null
          ? html`<tr><td>Evidence on disk (all teams)</td><td>${bytes(st.evidenceBytes)} <span class="mut">in ${st.evidenceRuns} run folder${st.evidenceRuns === 1 ? '' : 's'}</span></td></tr>
      <tr><td>Database size (all teams)</td><td>${bytes(st.dbBytes ?? 0)}${st.growth?.dbPerDay && st.growth.dbPerDay > 0 ? html` <span class="mut">growing ${bytes(st.growth.dbPerDay)} a day</span>` : ''}</td></tr>
      ${
        st.growth?.evidencePerDay && st.growth.evidencePerDay > 0
          ? html`<tr><td>Evidence growth</td><td>${bytes(st.growth.evidencePerDay)} a day${st.growth.daysToCap !== null ? html` <span class="mut">· about ${Math.round(st.growth.daysToCap)} day${Math.round(st.growth.daysToCap) === 1 ? '' : 's'} to the cap</span>` : ''}</td></tr>`
          : ''
      }
      ${st.disk ? html`<tr><td>Disk free for evidence</td><td>${bytes(st.disk.free)} <span class="mut">of ${bytes(st.disk.total)}</span></td></tr>` : ''}`
          : ''
      }</tbody></table>
    ${
      st.kinds?.some((k) => k.bytes > 0)
        ? (() => {
            const kinds = st.kinds,
              all = kinds.reduce((n, k) => n + k.bytes, 0),
              dup = kinds.reduce((n, k) => n + k.dupBytes, 0);
            const pct = (n: number, of: number) => (of ? `${Math.round((100 * n) / of)}%` : '–');
            return html`<h3>What evidence is made of</h3><table><thead><tr><th>Type</th><th>Stored</th><th>Share</th><th>Files</th><th>Also in other runs</th></tr></thead><tbody>${kinds.map(
              (k) =>
                html`<tr><td>${k.label}</td><td>${bytes(k.bytes)}</td><td>${pct(k.bytes, all)}</td><td>${k.files.toLocaleString('en-US')}</td><td>${k.dupBytes ? html`${bytes(k.dupBytes)} <span class="mut">(${pct(k.dupBytes, k.bytes)} of its type)</span>` : html`<span class="mut">–</span>`}</td></tr>`,
            )}</tbody></table><p class="mut">${
              dup > 0
                ? `${pct(dup, all)} of the stored bytes (${bytes(dup)}) are files with the same name and size as one in another run, which is what the report viewer is: every run's report carries its own copy. `
                : ''
            }Counted when evidence was last listed${st.kindsAt ? ` (${new Date(st.kindsAt).toISOString().slice(0, 16).replace('T', ' ')} UTC)` : ''}, at most every six hours.</p>`;
          })()
        : ''
    }
    ${
      st.teams
        ? html`<h3>Evidence by team</h3><table><thead><tr><th>Team</th><th>Stored</th><th>Runs</th><th>Quota (GB)</th></tr></thead><tbody>${st.teams.map(
            (
              t,
            ) => html`<tr><td>${t.name}</td><td>${bytes(t.bytes)}</td><td>${t.runs.toLocaleString('en-US')}</td>
          <td><form method="post" action="/settings/storage/quota" class="inl"><input type="hidden" name="team" value="${t.id}"><input type="text" name="quota_gb" value="${t.quotaGb ?? ''}" placeholder="no limit" inputmode="decimal" style="width:90px" aria-label="Evidence quota in GB for ${t.name}"> <button>Save</button></form></td></tr>`,
          )}</tbody></table><p class="mut">A team over its quota loses its oldest evidence first, down to 90% of it. The numbers are from the last hourly pass${st.snapshotAt ? html` (${when(st.snapshotAt)})` : ''}.</p>`
        : ''
    }</div>`
      : raw('');
  const mine = u.userId
    ? html`<div class="card" id="account"><h2>Your account</h2><form method="post" action="/settings/email" class="inl" style="margin-bottom:10px"><label style="margin:0">Email <input type="text" name="email" value="${d.myEmail ?? ''}" placeholder="you@example.com" style="width:260px"></label> <button class="sm">Save email</button></form>
    <h3>Change password</h3><form method="post" action="/settings/password">
    <label>Current password<input type="password" name="current" required autocomplete="current-password"></label>
    <label>New password<input type="password" name="next" required autocomplete="new-password"></label> <button class="pri">Change password</button></form></div>`
    : html`<div class="card" id="account"><h2>Your account</h2><p class="mut">You signed in with a login managed outside this page, so there is no password to change here.</p></div>`;
  const t2 = d.totp;
  const twofa = t2
    ? html`<div class="card" id="twofa"><h2>Two-factor sign-in</h2>
    ${
      t2.enabled
        ? html`<p>On. Signing in asks for a code from your authenticator app. Scripts should use API tokens, which are not affected.</p>
      <form method="post" action="/settings/2fa/disable" class="inl"><input type="password" name="password" placeholder="Your password" autocomplete="current-password" required style="width:180px"> <input type="text" name="code" placeholder="Code or recovery code" autocomplete="one-time-code" required style="width:190px"> <button class="sm dng">Turn off</button></form>`
        : t2.pending
          ? html`<p>Add this to your authenticator app (Google Authenticator, 1Password, Authy…), then enter the 6-digit code it shows.</p>
      <p>Key: <span class="mono" data-copy-inline="the key" style="user-select:all;font-size:15px">${t2.pending.secret}</span></p><p class="mut" style="word-break:break-all">Or open: <a href="${t2.pending.uri}">${t2.pending.uri}</a></p>
      <form method="post" action="/settings/2fa/confirm" class="inl"><input type="text" name="code" placeholder="123456" inputmode="numeric" autocomplete="one-time-code" required style="width:130px"> <button class="pri">Turn on</button></form>`
          : html`<p class="mut">Ask for a code from your phone, as well as your password, when you sign in.</p>${t2.ready ? html`<form method="post" action="/settings/2fa/start"><button>Set up</button></form>` : html`<div class="err">Set <span class="mono">SECRETS_KEY</span> on the control plane first: the key is stored encrypted.</div>`}`
    }</div>`
    : raw('');
  const aiLink = can(u, '*')
    ? html`<div class="card" id="model"><h2>Model connection</h2><p class="mut">Let workflows ask a language model, and give everyone an assistant that answers questions about the checks. <a href="/settings/ai" style="text-decoration:underline">Set it up</a>. Off until you turn it on.</p></div>`
    : raw('');
  const site = u.superadmin
    ? html`<div class="card" id="teams"><h2>Teams</h2><p class="mut">Provisioning from your identity provider: <a href="/scim" style="text-decoration:underline">SCIM tokens</a>.</p>
    <p class="mut">Each team has its own checks, agents, alerts, maintenance windows, tests code and people.</p>
    <table><thead><tr><th>Team</th><th>Checks</th><th>Agents</th><th>People</th><th>Created</th><th><span class="sr">Actions</span></th></tr></thead><tbody>
    ${d.orgs.map(
      (
        o,
      ) => html`<tr><td>${o.name} <span class="mut">${o.slug}</span></td><td>${o.checks}</td><td>${o.agents}</td><td>${o.members}</td><td>${when(o.created_at)}</td>
      <td>${d.orgs.length > 1 ? html`<details><summary class="btn sm dng">Delete</summary><form method="post" action="/settings/orgs/${o.slug}/delete" class="inl" style="margin-top:8px"><input type="text" name="confirm" placeholder="Type ${o.name} to confirm" autocomplete="off" style="width:220px"> <button class="sm dng">Delete team and all its data</button></form></details>` : ''}</td></tr>`,
    )}</tbody></table>
    <form method="post" action="/settings/orgs" class="inl" style="margin-top:14px"><input type="text" name="name" placeholder="New team name" required style="width:240px"> <button class="pri">Create team</button></form></div>
    <div class="card"><h2>Everyone</h2><table><thead><tr><th>Username</th><th>Teams</th><th>Last sign-in</th><th><span class="sr">Actions</span></th></tr></thead><tbody>
    ${d.all.map(
      (
        m,
      ) => html`<tr><td>${m.username}${m.superadmin ? html` <span class="chip">site admin</span>` : ''}${m.disabled ? html` <span class="chip">disabled</span>` : ''}</td>
      <td>${m.memberships ?? html`<span class="mut">none</span>`}</td><td>${m.last_login ? when(m.last_login) : html`<span class="mut">never</span>`}</td>
      <td class="inl"><form method="post" action="/settings/users/${m.id}/disable"><button class="sm">${m.disabled ? 'Enable' : 'Disable'}</button></form>
      <form method="post" action="/settings/users/${m.id}/superadmin"><button class="sm">${m.superadmin ? 'Remove site admin' : 'Make site admin'}</button></form>${m.totp_enabled ? html`<form method="post" action="/settings/users/${m.id}/reset-2fa"><button class="sm dng" title="They lost their phone and recovery codes">Reset 2FA</button></form>` : ''}</td></tr>`,
    )}</tbody></table></div>`
    : raw('');
  // Only the parts of this page itself: roles and the model connection have pages of their own.
  const here: SettingsTab[] = settingsTabsFor(u).filter((t) => t !== 'roles' && t !== 'model');
  const tab = (here.includes(d.tab as SettingsTab) ? d.tab : here[0]) as SettingsTab;
  const body: Record<string, Raw> = {
    people: members,
    tokens,
    storage,
    account: html`${mine}${twofa}`,
    teams: site,
  };
  return layout(
    'Settings',
    u,
    '/settings',
    html`<h1>Settings</h1>${settingsTabs(u, tab)}${flash}${body[tab] ?? raw('')}`,
  );
}

/** A small centred page for the no-sign-in flows (forgot password, set password). */
export function linkPage(title: string, body: Raw): string {
  return authShell(
    title,
    `<h1>${esc(title)}</h1><div class="card" style="margin-top:18px">${body.s}</div>`,
  );
}
