import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from './config';
import type { Db } from './db';
import { RULE_KINDS } from './alertrules';
import { closeEnded, deleteRules } from './alerts';
import { EMAIL_RE, recipientsOf } from './notify';
import { lintSettings, readSettings, secretsIn, type Settings } from './channelsettings';
import { TemplateError, lint as lintTemplate } from './templating';
import { secretRefs } from './secrets';
import { clearStatusCache } from './statuspage';
import { recordChange, ChangeError } from './changes';
import type { Input } from './views';
import { param } from './input';

/**
 * Everything that makes a team's setup reproducible, for the API (and so for Terraform): alert
 * channels and rules, status pages and
 * maintenance windows. The sign-in interface and the API check input with the same functions, so a
 * rule means the same thing either way.
 */
export class ManageError extends Error {
  constructor(
    msg: string,
    readonly status = 400,
  ) {
    super(msg);
  }
}
const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const has = (v: unknown) => v !== undefined && v !== null && String(v) !== '';

// ---------------------------------------------------------------- alert channels

export interface ChannelValues {
  name: string;
  kind: string;
  target: string;
  sign: string | null;
  settings: Settings | null;
  settingsGiven: boolean;
}
export async function validateChannel(
  db: Db,
  orgId: string,
  b: Input,
  mailOk: boolean,
): Promise<ChannelValues> {
  const kind = String(b.kind),
    name = String(b.name ?? '').trim();
  if (
    !name ||
    !['slack', 'webhook', 'email', 'pagerduty', 'opsgenie', 'teams', 'sms'].includes(kind)
  )
    throw new ManageError('Channel needs a name and a kind.');
  let target = '',
    sign: string | null = null;
  if (kind === 'email') {
    if (!mailOk)
      throw new ManageError('Email is not set up on this server: set SMTP_URL and restart.');
    const to = recipientsOf(String(b.recipients ?? ''));
    if (!to.length || to.length > 20 || !to.every((a) => EMAIL_RE.test(a)))
      throw new ManageError('Enter one to 20 valid email addresses, separated by commas.');
    target = to.join(', ');
  } else if (kind === 'pagerduty' || kind === 'opsgenie') {
    target = String(b.url ?? '').trim(); // the integration key; may be {{secret.NAME}}
    if (!target || /\s/.test(target))
      throw new ManageError(
        kind === 'pagerduty'
          ? 'Enter the PagerDuty Events API v2 integration (routing) key.'
          : 'Enter the Opsgenie API integration key.',
      );
  } else {
    target = String(b.url ?? '').trim();
    if (kind === 'sms' && !target)
      throw new ManageError('Enter the URL of your text-message gateway.');
    let ok = true;
    try {
      ok = ['http:', 'https:'].includes(
        new URL(target.replace(/\{\{\s*secret\.[A-Za-z0-9_]+\s*\}\}/g, 'x')).protocol,
      );
    } catch {
      ok = false;
    }
    if (!ok) throw new ManageError('Channel needs a valid http(s) URL.');
    const sg = String(b.sign_secret ?? '')
      .trim()
      .toUpperCase();
    if (sg && kind === 'webhook') sign = sg;
  }
  // What the channel sends. Missing = the standard message (a channel made before templates, or an
  // API call that does not care).
  let settings: Settings | null = null;
  if ((b.settings !== undefined && b.settings !== null) || kind === 'sms') {
    try {
      settings = readSettings(
        kind,
        b.settings ?? (kind === 'sms' ? { to: b.recipients ?? '' } : {}),
      );
      if (kind === 'sms' && b.recipients && !settings.to) settings.to = String(b.recipients);
      const bad = lintSettings(kind, settings);
      if (bad) throw new TemplateError(bad);
    } catch (e) {
      if (e instanceof TemplateError) throw new ManageError(e.message);
      throw e;
    }
  }
  const refs = [
    ...secretRefs(kind === 'email' ? '' : target, null),
    ...(sign ? [sign] : []),
    ...(settings ? secretsIn(settings) : []),
  ];
  if (refs.length) {
    const have = new Set(
      (
        await db.query('SELECT name FROM secrets WHERE org_id = $1 AND name = ANY($2)', [
          orgId,
          refs,
        ])
      ).rows.map((r) => r.name),
    );
    const missing = refs.filter((n) => !have.has(n));
    if (missing.length)
      throw new ManageError(
        `Unknown secret: ${missing.join(', ')}. Create it in the Library first.`,
      );
  }
  return { name, kind, target, sign, settings, settingsGiven: settings !== null };
}
export async function saveChannel(
  db: Db,
  orgId: string,
  v: ChannelValues,
  id?: string,
): Promise<string> {
  try {
    if (id) {
      const r = await db.query(
        'UPDATE alert_channels SET name = $2, kind = $3, url = $4, sign_secret = $5, settings = CASE WHEN $8 THEN $7::jsonb ELSE settings END WHERE id = $1 AND org_id = $6 RETURNING id',
        [id, v.name, v.kind, v.target, v.sign, orgId, v.settings, v.settingsGiven],
      );
      if (!r.rowCount) throw new ManageError('not found', 404);
      return id;
    }
    return (
      await db.query(
        'INSERT INTO alert_channels (name, kind, url, sign_secret, org_id, settings) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
        [v.name, v.kind, v.target, v.sign, orgId, v.settings],
      )
    ).rows[0].id;
  } catch (e) {
    if ((e as { code?: string }).code === '23505')
      throw new ManageError('A channel with that name already exists.', 409);
    throw e;
  }
}

// ---------------------------------------------------------------- alert rules

export interface RuleValues {
  name: string;
  checkId: string | null;
  kind: string;
  threshold: number;
  consecutive: number;
  channelId: string | null;
  template: string | null;
  errorContains: string | null;
  renotify: number | null;
  severity: string;
  escChannelId: string | null;
  escAfter: number | null;
  minAgents: number | null;
  enabled: boolean;
  tag: string | null;
  checkType: string | null;
  description: string | null;
  /** More channels to tell besides the first; undefined leaves a saved rule's list alone. */
  extraChannelIds?: string[];
}
/** Resolves a reference to one of this team's rows by id or by name/slug. */
async function ref(
  db: Db,
  orgId: string,
  table: 'checks' | 'alert_channels',
  col: 'slug' | 'name',
  v: unknown,
): Promise<string | null> {
  if (!has(v)) return null;
  const s = String(v).trim();
  const r = (
    await db.query(
      `SELECT id FROM ${table} WHERE org_id = $1 AND (${isUuid(s) ? 'id = $2::uuid' : `${col} = $2`}) LIMIT 1`,
      [orgId, s],
    )
  ).rows[0];
  return r?.id ?? null;
}
export async function validateRule(db: Db, orgId: string, b: Input): Promise<RuleValues> {
  const consecutive = Number(b.consecutive);
  let threshold = Number(b.threshold || 0);
  if (b.kind === 'duration_anomaly') {
    threshold = Number(b.threshold || 4);
    if (!(threshold >= 2 && threshold <= 10))
      throw new ManageError(
        'Sensitivity for a baseline rule is between 2 (touchy) and 10 (only big jumps). 4 is a good start.',
      );
  }
  if (
    !String(b.name ?? '').trim() ||
    !RULE_KINDS.includes(String(b.kind)) ||
    !Number.isInteger(consecutive) ||
    consecutive < 1 ||
    consecutive > 100 ||
    !Number.isFinite(threshold)
  )
    throw new ManageError('Rule needs a name, a condition, and 1–100 runs in a row.');
  const renotify = !has(b.renotify_minutes) ? null : Number(b.renotify_minutes);
  const severity = String(b.severity ?? 'critical');
  if (
    (renotify !== null && (!Number.isInteger(renotify) || renotify < 5 || renotify > 10080)) ||
    !['critical', 'error', 'warning', 'info'].includes(severity)
  )
    throw new ManageError(
      'Remind every 5 minutes to 7 days (or leave empty), and pick a severity.',
    );
  const checkId = await ref(db, orgId, 'checks', 'slug', b.check_id ?? b.check);
  if (has(b.check_id ?? b.check) && !checkId)
    throw new ManageError(`Unknown check "${String(b.check_id ?? b.check)}".`);
  const channelId = await ref(db, orgId, 'alert_channels', 'name', b.channel_id ?? b.channel);
  if (has(b.channel_id ?? b.channel) && !channelId)
    throw new ManageError(`Unknown channel "${String(b.channel_id ?? b.channel)}".`);
  const escAfter = !has(b.escalate_after_minutes) ? null : Number(b.escalate_after_minutes);
  const escChannelId = await ref(
    db,
    orgId,
    'alert_channels',
    'name',
    b.escalate_channel_id ?? b.escalate_channel,
  );
  if (
    escAfter !== null &&
    (!Number.isInteger(escAfter) || escAfter < 5 || escAfter > 10080 || !escChannelId)
  )
    throw new ManageError('To escalate, pick a channel and a delay of 5 minutes to 7 days.');
  const minAgents = !has(b.min_agents) ? null : Number(b.min_agents);
  if (minAgents !== null && (!Number.isInteger(minAgents) || minAgents < 1 || minAgents > 100))
    throw new ManageError(
      '“Seen by at least” is a whole number of locations, 1 to 100 (or leave it empty to alert for each location on its own).',
    );
  const tag =
    String(b.tag ?? '')
      .trim()
      .slice(0, 60) || null;
  const checkType = String(b.check_type ?? '').trim() || null;
  if (checkType && !/^[a-z0-9_]{2,20}$/.test(checkType))
    throw new ManageError('The kind of check is a name such as http, ping or browser.');
  if ((tag || checkType) && checkId)
    throw new ManageError(
      'Pick one check, or a tag or a kind of check, not both: a rule for one check already knows which one.',
    );
  let extraChannelIds: string[] | undefined;
  const rawExtra = b.extra_channels ?? b.extra_channel_ids;
  if (rawExtra !== undefined) {
    const list = (Array.isArray(rawExtra) ? rawExtra : String(rawExtra).split(',')).map((x) =>
      String(x).trim(),
    );
    extraChannelIds = [];
    for (const name of list.filter(Boolean)) {
      const id = await ref(db, orgId, 'alert_channels', 'name', name);
      if (!id) throw new ManageError(`Unknown channel "${name}".`);
      if (id !== channelId && !extraChannelIds.includes(id)) extraChannelIds.push(id);
    }
  }
  const template =
    String(b.message_template ?? '')
      .trim()
      .slice(0, 2000) || null;
  const tplError = template ? lintTemplate(template) : null;
  if (tplError) throw new ManageError(`Message: ${tplError}`);
  return {
    name: String(b.name).trim(),
    checkId,
    kind: String(b.kind),
    threshold,
    consecutive,
    channelId,
    template,
    errorContains:
      String(b.error_contains ?? '')
        .trim()
        .slice(0, 200) || null,
    renotify,
    severity,
    escChannelId: escAfter === null ? null : escChannelId,
    escAfter,
    minAgents,
    tag,
    checkType,
    description:
      String(b.description ?? '')
        .trim()
        .slice(0, 300) || null,
    extraChannelIds,
    enabled: b.enabled === undefined ? true : !!b.enabled && b.enabled !== 'false',
  };
}
async function setExtraChannels(db: Db, ruleId: string, ids: string[] | undefined): Promise<void> {
  if (ids === undefined) return;
  await db.query('DELETE FROM alert_rule_channels WHERE rule_id = $1', [ruleId]);
  for (const c of ids)
    await db.query(
      'INSERT INTO alert_rule_channels (rule_id, channel_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [ruleId, c],
    );
}
export async function saveRule(db: Db, orgId: string, v: RuleValues, id?: string): Promise<string> {
  const args = [
    v.name,
    v.checkId,
    v.kind,
    v.threshold,
    v.consecutive,
    v.channelId,
    orgId,
    v.template,
    v.errorContains,
    v.renotify,
    v.severity,
    v.escChannelId,
    v.escAfter,
    v.enabled,
    v.minAgents,
    v.tag,
    v.checkType,
    v.description,
  ];
  if (id) {
    const r = await db.query(
      `UPDATE alert_rules SET name=$1, check_id=$2, kind=$3, threshold=$4, consecutive=$5, channel_id=$6, message_template=$8, error_contains=$9, renotify_minutes=$10, severity=$11, escalate_channel_id=$12, escalate_after_minutes=$13, enabled=$14, min_agents=$15, tag=$16, check_type=$17, description=$18 WHERE id = $19 AND org_id = $7 RETURNING id`,
      [...args, id],
    );
    if (!r.rowCount) throw new ManageError('not found', 404);
    await setExtraChannels(db, id, v.extraChannelIds);
    await closeEnded(db, orgId); // it may have been turned off, or watch other checks now
    return id;
  }
  const made = (
    await db.query(
      `INSERT INTO alert_rules (name, check_id, kind, threshold, consecutive, channel_id, org_id, message_template, error_contains, renotify_minutes, severity, escalate_channel_id, escalate_after_minutes, enabled, min_agents, tag, check_type, description)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
      args,
    )
  ).rows[0].id;
  await setExtraChannels(db, made, v.extraChannelIds);
  return made;
}

// ---------------------------------------------------------------- status pages

export interface Branding {
  customDomain: string | null;
  accent: string | null;
  footer: string;
  homeUrl: string;
}
/** The look and address of a public page: its own domain, an accent colour, a link home and a line of footer text. */
export function readBranding(b: Input): Branding {
  const domain = String(b.custom_domain ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
  if (domain && !/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain))
    throw new ManageError(
      'The domain must be a host name such as status.example.com (no http:// and no path).',
    );
  const accent = String(b.accent ?? '')
    .trim()
    .toLowerCase();
  if (accent && !/^#[0-9a-f]{6}$/.test(accent))
    throw new ManageError('The accent colour is a hex colour such as #0b5cd5.');
  const home = String(b.home_url ?? '').trim();
  if (home && !/^https?:\/\/[^\s<>"]+$/i.test(home))
    throw new ManageError('The home link must be a full http(s) address.');
  return {
    customDomain: domain || null,
    accent: accent || null,
    footer: String(b.footer ?? '')
      .trim()
      .slice(0, 200),
    homeUrl: home.slice(0, 300),
  };
}

export interface PageValues {
  slug: string;
  title: string;
  description: string;
  banner: string;
  published: boolean;
  components: { checkId: string; label: string }[];
  branding: Branding;
  channelIds: string[] | null;
}
export async function validatePage(db: Db, orgId: string, b: Input): Promise<PageValues> {
  const title = String(b.title ?? '')
      .trim()
      .slice(0, 80),
    slug = String(b.slug ?? '')
      .trim()
      .toLowerCase();
  if (!title || !/^[a-z0-9][a-z0-9-]{1,48}$/.test(slug))
    throw new ManageError(
      'Give it a title and a URL name of 2 to 49 lowercase letters, digits or dashes.',
    );
  const comps: PageValues['components'] = [];
  for (const c of Array.isArray(b.components) ? (b.components as Input[]) : []) {
    const checkId = await ref(db, orgId, 'checks', 'slug', c.check);
    if (!checkId) throw new ManageError(`Unknown check "${String(c.check)}" in components.`);
    if (comps.some((x) => x.checkId === checkId))
      throw new ManageError(`Check "${String(c.check)}" is listed twice.`);
    comps.push({
      checkId,
      label: String(c.label ?? '')
        .trim()
        .slice(0, 80),
    });
  }
  const channelIds: string[] | null = Array.isArray(b.channels) ? [] : null; // names or ids of alert channels to tell as well; absent leaves them as they are
  for (const c of Array.isArray(b.channels) ? (b.channels as unknown[]) : []) {
    const id = await ref(db, orgId, 'alert_channels', 'name', c);
    if (!id) throw new ManageError(`Unknown channel "${String(c)}" in channels.`);
    if (!channelIds!.includes(id)) channelIds!.push(id);
  }
  return {
    branding: readBranding(b),
    channelIds,
    slug,
    title,
    description: String(b.description ?? '')
      .trim()
      .slice(0, 200),
    banner: String(b.banner ?? '')
      .trim()
      .slice(0, 300),
    published: b.published === true || b.published === 'on' || b.published === 'true',
    components: comps,
  };
}
export async function savePage(db: Db, orgId: string, v: PageValues, id?: string): Promise<string> {
  let pid = id;
  try {
    if (id) {
      const r = await db.query(
        'UPDATE status_pages SET slug=$2, title=$3, description=$4, banner=$5, published=$6, custom_domain=$8, accent=$9, footer=$10, home_url=$11 WHERE id = $1 AND org_id = $7 RETURNING id',
        [
          id,
          v.slug,
          v.title,
          v.description,
          v.banner,
          v.published,
          orgId,
          v.branding.customDomain,
          v.branding.accent,
          v.branding.footer,
          v.branding.homeUrl,
        ],
      );
      if (!r.rowCount) throw new ManageError('not found', 404);
    } else
      pid = (
        await db.query(
          'INSERT INTO status_pages (org_id, slug, title, description, banner, published, custom_domain, accent, footer, home_url) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
          [
            orgId,
            v.slug,
            v.title,
            v.description,
            v.banner,
            v.published,
            v.branding.customDomain,
            v.branding.accent,
            v.branding.footer,
            v.branding.homeUrl,
          ],
        )
      ).rows[0].id;
  } catch (e) {
    if ((e as { code?: string }).code === '23505')
      throw new ManageError(
        (e as { constraint?: string }).constraint?.includes('custom_domain')
          ? 'That domain already belongs to another status page.'
          : 'That URL name is taken. Pick another.',
        409,
      );
    throw e;
  }
  if (v.channelIds) {
    await db.query('DELETE FROM status_page_channels WHERE page_id = $1', [pid]);
    for (const c of v.channelIds)
      await db.query(
        'INSERT INTO status_page_channels (page_id, channel_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [pid, c],
      );
  }
  await db.query('DELETE FROM status_page_components WHERE page_id = $1', [pid]);
  for (const [i, c] of v.components.entries())
    await db.query(
      `INSERT INTO status_page_components (page_id, check_id, label, position) VALUES ($1,$2,COALESCE(NULLIF($3,''),(SELECT name FROM checks WHERE id = $2)),$4)`,
      [pid, c.checkId, c.label, i + 1],
    );
  clearStatusCache();
  return pid!;
}

// ---------------------------------------------------------------- the API

export function registerManage(
  api: FastifyInstance,
  db: Db,
  cfg: Config,
  mailOk: boolean,
  org: (req: FastifyRequest) => string,
  actor: (req: FastifyRequest) => string,
): void {
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not found' });
  const wrap = async (reply: FastifyReply, fn: () => Promise<unknown>) => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ManageError || e instanceof ChangeError)
        return reply.code((e as ManageError).status ?? 400).send({ error: e.message });
      throw e;
    }
  };
  const idOf = (req: FastifyRequest) => param(req, 'id');
  // A webhook URL or integration key is a credential: it is accepted and stored but never sent back
  // (only where it points).
  const hostOf = (u: unknown) => {
    try {
      return new URL(String(u).replace(/\{\{\s*secret\.[A-Za-z0-9_]+\s*\}\}/g, 'x')).host;
    } catch {
      return null;
    }
  };
  // Header values may hold a credential someone typed in, so only the header names come back.
  const settingsJson = (st: Settings | null) =>
    st
      ? { ...st, ...(st.headers ? { headers: st.headers.map((h) => ({ name: h.name })) } : {}) }
      : null;
  const channelJson = (r: Input) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    enabled: r.enabled,
    sign_secret: r.sign_secret ?? null,
    settings: settingsJson(r.settings as Settings | null),
    ...(r.kind === 'email'
      ? { recipients: r.url }
      : r.kind === 'sms'
        ? {
            url_set: true,
            url_host: hostOf(r.url),
            recipients: (r.settings as Settings | null)?.to ?? '',
          }
        : {
            url_set: true,
            url_host: r.kind === 'pagerduty' || r.kind === 'opsgenie' ? null : hostOf(r.url),
          }),
  });

  api.get('/alerts/channels', async (req) => ({
    channels: (
      await db.query('SELECT * FROM alert_channels WHERE org_id = $1 ORDER BY name', [org(req)])
    ).rows.map(channelJson),
  }));
  api.get('/alerts/channels/:id', async (req, reply) => {
    const r = isUuid(idOf(req))
      ? (
          await db.query('SELECT * FROM alert_channels WHERE id = $1 AND org_id = $2', [
            idOf(req),
            org(req),
          ])
        ).rows[0]
      : undefined;
    return r ? channelJson(r) : notFound(reply);
  });
  api.post('/alerts/channels', async (req, reply) =>
    wrap(reply, async () =>
      reply.code(201).send({
        id: await saveChannel(
          db,
          org(req),
          await validateChannel(db, org(req), (req.body ?? {}) as Input, mailOk),
        ),
      }),
    ),
  );
  api.put('/alerts/channels/:id', async (req, reply) =>
    wrap(reply, async () => {
      if (!isUuid(idOf(req))) return notFound(reply);
      return {
        id: await saveChannel(
          db,
          org(req),
          await validateChannel(db, org(req), (req.body ?? {}) as Input, mailOk),
          idOf(req),
        ),
      };
    }),
  );
  api.delete('/alerts/channels/:id', async (req, reply) =>
    isUuid(idOf(req)) &&
    ((
      await db.query('DELETE FROM alert_channels WHERE id = $1 AND org_id = $2', [
        idOf(req),
        org(req),
      ])
    ).rowCount ?? 0) > 0
      ? reply.code(204).send()
      : notFound(reply),
  );

  const ruleSql = `SELECT r.id, r.name, r.kind, r.threshold::float8 AS threshold, r.consecutive, r.enabled, r.severity, r.message_template, r.error_contains, r.renotify_minutes, r.escalate_after_minutes, r.min_agents, r.tag, r.check_type, r.description,
      (SELECT coalesce(array_agg(x.name ORDER BY x.name), '{}') FROM alert_rule_channels rc JOIN alert_channels x ON x.id = rc.channel_id WHERE rc.rule_id = r.id) AS extra_channels,
      c.slug AS "check", ch.name AS channel, ec.name AS escalate_channel, (r.muted_until IS NOT NULL AND r.muted_until > now()) AS muted
    FROM alert_rules r LEFT JOIN checks c ON c.id = r.check_id LEFT JOIN alert_channels ch ON ch.id = r.channel_id LEFT JOIN alert_channels ec ON ec.id = r.escalate_channel_id WHERE r.org_id = $1`;
  api.get('/alerts/rules', async (req) => ({
    rules: (await db.query(`${ruleSql} ORDER BY r.name`, [org(req)])).rows,
  }));
  api.get('/alerts/rules/:id', async (req, reply) => {
    const r = isUuid(idOf(req))
      ? (await db.query(`${ruleSql} AND r.id = $2`, [org(req), idOf(req)])).rows[0]
      : undefined;
    return r ?? notFound(reply);
  });
  api.post('/alerts/rules', async (req, reply) =>
    wrap(reply, async () =>
      reply.code(201).send({
        id: await saveRule(
          db,
          org(req),
          await validateRule(db, org(req), (req.body ?? {}) as Input),
        ),
      }),
    ),
  );
  api.put('/alerts/rules/:id', async (req, reply) =>
    wrap(reply, async () => {
      if (!isUuid(idOf(req))) return notFound(reply);
      return {
        id: await saveRule(
          db,
          org(req),
          await validateRule(db, org(req), (req.body ?? {}) as Input),
          idOf(req),
        ),
      };
    }),
  );
  api.delete('/alerts/rules/:id', async (req, reply) =>
    isUuid(idOf(req)) && (await deleteRules(db, org(req), [idOf(req)])) > 0
      ? reply.code(204).send()
      : notFound(reply),
  );

  const pageJson = async (r: Input) => ({
    id: r.id,
    slug: r.slug,
    title: r.title,
    description: r.description,
    banner: r.banner,
    published: r.published,
    url: `${cfg.publicUrl}/status/${r.slug}`,
    custom_domain: r.custom_domain ?? null,
    accent: r.accent ?? null,
    footer: r.footer ?? '',
    home_url: r.home_url ?? '',
    has_logo: !!r.logo_type,
    channels: (
      await db.query(
        'SELECT c.name FROM status_page_channels pc JOIN alert_channels c ON c.id = pc.channel_id WHERE pc.page_id = $1 ORDER BY c.name',
        [r.id],
      )
    ).rows.map((x) => x.name),
    components: (
      await db.query(
        'SELECT c.slug AS check, s.label FROM status_page_components s JOIN checks c ON c.id = s.check_id WHERE s.page_id = $1 ORDER BY s.position',
        [r.id],
      )
    ).rows,
  });
  api.get('/status-pages/:id', async (req, reply) => {
    const r = isUuid(idOf(req))
      ? (
          await db.query('SELECT * FROM status_pages WHERE id = $1 AND org_id = $2', [
            idOf(req),
            org(req),
          ])
        ).rows[0]
      : undefined;
    return r ? pageJson(r) : notFound(reply);
  });
  api.post('/status-pages', async (req, reply) =>
    wrap(reply, async () =>
      reply.code(201).send({
        id: await savePage(
          db,
          org(req),
          await validatePage(db, org(req), (req.body ?? {}) as Input),
        ),
      }),
    ),
  );
  api.put('/status-pages/:id', async (req, reply) =>
    wrap(reply, async () => {
      if (!isUuid(idOf(req))) return notFound(reply);
      return {
        id: await savePage(
          db,
          org(req),
          await validatePage(db, org(req), (req.body ?? {}) as Input),
          idOf(req),
        ),
      };
    }),
  );
  api.delete('/status-pages/:id', async (req, reply) => {
    const n = isUuid(idOf(req))
      ? (
          await db.query('DELETE FROM status_pages WHERE id = $1 AND org_id = $2', [
            idOf(req),
            org(req),
          ])
        ).rowCount
      : 0;
    clearStatusCache();
    return n ? reply.code(204).send() : notFound(reply);
  });

  api.get('/maintenance/:id', async (req, reply) => {
    const r = isUuid(idOf(req))
      ? (
          await db.query(
            `SELECT w.id, w.name, w.starts_at, w.ends_at, w.weekly, c.slug AS "check", a.name AS agent FROM maintenance_windows w LEFT JOIN checks c ON c.id = w.check_id LEFT JOIN agents a ON a.id = w.agent_id WHERE w.id = $1 AND w.org_id = $2`,
            [idOf(req), org(req)],
          )
        ).rows[0]
      : undefined;
    return r ?? notFound(reply);
  });
  api.delete('/maintenance/:id', async (req, reply) =>
    isUuid(idOf(req)) &&
    ((
      await db.query('DELETE FROM maintenance_windows WHERE id = $1 AND org_id = $2', [
        idOf(req),
        org(req),
      ])
    ).rowCount ?? 0) > 0
      ? reply.code(204).send()
      : notFound(reply),
  );
  api.get('/changes/:id', async (req, reply) => {
    const r = isUuid(idOf(req))
      ? (
          await db.query(
            `SELECT e.id, e.ts, e.kind, e.title, e.detail, e.url, e.tag, e.group_name AS "group", c.slug AS "check", e.created_by, e.source FROM change_events e LEFT JOIN checks c ON c.id = e.check_id WHERE e.id = $1 AND e.org_id = $2`,
            [idOf(req), org(req)],
          )
        ).rows[0]
      : undefined;
    return r ?? notFound(reply);
  });
  api.delete('/changes/:id', async (req, reply) =>
    isUuid(idOf(req)) &&
    ((
      await db.query('DELETE FROM change_events WHERE id = $1 AND org_id = $2', [
        idOf(req),
        org(req),
      ])
    ).rowCount ?? 0) > 0
      ? reply.code(204).send()
      : notFound(reply),
  );
  void actor;
  void recordChange;
}
