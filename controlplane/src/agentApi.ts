import { freeName, nameFromHost, renameAgent } from './agentnames';
import { RateLimiter, limited } from './ratelimit';
import { contentType, evidenceFor, objectClient, walk } from './evidence';
import { PlanError, fetchPictures, issueLinks, missingFiles, readPlan } from './directupload';
import { readReported } from './regions';
import { parseSysinfo } from './agentsysinfo';
import { parseHealth } from './agenthealth';
import { readEcho } from './a2a';
import { picturesCompared } from './pendingeval';
import { MAX_SHOT_BYTES, compareRunShots, visualError, type VisualRun } from './visualrun';
import { S3Error } from './s3';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform, pipeline } from 'node:stream';
import zlib from 'node:zlib';
import * as tar from 'tar';
import { asSystem, Q, setScopeOrg } from './db';
import { sha256 } from './auth';
import { getRepo, orgTestsDir } from './testrepo';
import { serveTrust } from './certstore';
import { jpegFromBase64 } from './framestore';
import { cleanLiveSteps, storeLive } from './livestore';
import { HttpError } from './httperror';
import { cut } from './bulk';
import { BusyError, Coalescer } from './coalesce';
import { resultIntake, type AgentRow, type Deps } from './ingest';
import { jobDesk, wantedByOlder, wantedOf, type Wanted } from './leasing';
import { registerRecordingAgent } from './recording';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The most a compressed request body may expand to. */
const MAX_INFLATED = 64 * 1024 * 1024;
/** Most results accepted in one batch. */
export const MAX_BATCH = 200;

/**
 * Streams a .tar.gz into dir, refusing anything above maxBytes. Only regular files and
 * folders are written (no symlinks or devices); tar itself refuses '..' and absolute paths.
 */
async function extractLimited(
  src: NodeJS.ReadableStream,
  dir: string,
  maxBytes: number,
  maxMb: number,
): Promise<void> {
  let seen = 0;
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      seen += chunk.length;
      if (seen > maxBytes) {
        cb(new HttpError(413, `artifacts larger than ${maxMb} MB`));
        return;
      }
      cb(null, chunk);
    },
  });
  // a failure of the upload (the sender hung up) or of the limit ends the stream of the archive,
  // and so the extraction, with that error
  pipeline(src as Readable, limiter, () => undefined);
  try {
    await tar.extract({
      cwd: dir,
      input: Readable.toWeb(limiter) as ReadableStream<Uint8Array>,
      filter: (_p, entry) => entry.type === 'File' || entry.type === 'Directory',
    });
  } catch (e) {
    if (e instanceof HttpError) throw e;
    const err = e as Error & { tarCode?: string; code?: string };
    // an archive that is not a tar file (or is damaged) is the sender's mistake: a refusal, not a
    // server error
    if (err.tarCode || /^TAR_/.test(String(err.code)))
      throw new HttpError(400, `the evidence upload is not a valid archive (${err.message})`);
    throw e;
  }
}

export function registerAgentApi(app: FastifyInstance, deps: Deps): void {
  const { db, cfg } = deps;
  const takeIn = resultIntake(deps);
  const desk = jobDesk(deps);

  /** The agents with these tokens, looked up together for the requests that arrive together. Never remembered: a removed agent is out at once. */
  type Caller = AgentRow & { org_slug: string; name_auto: boolean };
  const callers = new Coalescer<string, Caller | undefined>(
    (_, hashes) =>
      asSystem(async () => {
        const { rows } = await db.query<Caller & { token_hash: string }>(
          `SELECT a.token_hash, a.id, a.name, a.site, a.enabled, a.org_id, a.name_auto, a.provider, a.region, o.slug AS org_slug,
                  coalesce(a.last_seen < now() - interval '10 seconds', true) AS quiet
             FROM agents a JOIN orgs o ON o.id = a.org_id WHERE a.token_hash = ANY($1::text[])`,
          [hashes],
        );
        const byHash = new Map(rows.map(({ token_hash, ...agent }) => [token_hash, agent]));
        return hashes.map((h) => {
          const agent = byHash.get(h);
          return agent && { ...agent };
        });
      }),
    { perKey: 2, maxItems: 500, maxWaitMs: 15_000 },
  );

  // A server that stops answers the requests that wait for jobs at once, so the agents ask another one and it does not have to wait for them.
  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
    deps.wake?.wakeAll();
  });

  const agentLimit = new RateLimiter(cfg.agentRatePerMin),
    badAgentTokens = new RateLimiter(cfg.agentRatePerMin > 0 ? 60 : 0);
  app.register(
    async (api) => {
      api.addContentTypeParser('application/gzip', (_req, payload, done) => done(null, payload));

      // Agents compress large JSON bodies (results with thousands of requests, batches). The body
      // is inflated here, with a cap on the inflated size
      // so a small compressed upload cannot become an enormous one. Uploads of evidence
      // (application/gzip) are left alone: they are stored, not read.
      api.addHook('preParsing', async (req, _reply, payload) => {
        if (
          String(req.headers['content-encoding'] ?? '').toLowerCase() !== 'gzip' ||
          String(req.headers['content-type'] ?? '').startsWith('application/gzip')
        )
          return payload;
        delete req.headers['content-encoding'];
        delete req.headers['content-length'];
        let seen = 0;
        const cap = new Transform({
          transform(chunk, _enc, cb) {
            seen += chunk.length;
            if (seen > MAX_INFLATED)
              cb(new HttpError(413, 'request body too large once uncompressed'));
            else cb(null, chunk);
          },
        });
        const gunzip = zlib.createGunzip();
        // pipeline() cleans up every stream in the chain on the first error and keeps a late error
        // from becoming an unhandled one;
        // the reader of `cap` (Fastify) still receives the error and answers 400 or 413.
        pipeline(payload, gunzip, cap, (e) => {
          if (e)
            cap.destroy(
              e instanceof HttpError
                ? e
                : new HttpError(400, `could not read the compressed body: ${e.message}`),
            );
        });
        return cap;
      });

      // The control plane's clock to the millisecond, so an agent can tell how far its own is off (Date has whole
      // seconds). Results carry that offset back, and ingest places the run on this clock (see correctStart).
      api.addHook('onSend', async (_req, reply, payload) => {
        reply.header('x-vantageprobe-time', String(Date.now()));
        return payload;
      });

      api.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
        const h = req.headers.authorization;
        const token = h?.startsWith('Bearer ') ? h.slice(7).trim() : '';
        if (!token) return reply.code(401).send({ error: 'missing bearer token' });
        const agent = await callers.add('', sha256(token));
        if (!agent) {
          if (limited(badAgentTokens, `bad:${req.ip}`, reply)) return reply;
          return reply.code(401).send({ error: 'invalid token' });
        }
        if (limited(agentLimit, `agent:${agent.id}`, reply)) return reply;
        req.agent = agent;
        setScopeOrg(agent.org_id);
      });

      api.setErrorHandler((error: unknown, _req, reply) => {
        const err = error as Error & { statusCode?: number };
        if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
        if (err instanceof BusyError)
          return reply.code(503).header('retry-after', '5').send({ error: err.message });
        const status = err.statusCode ?? 500;
        if (status >= 500) console.error(err);
        return reply.code(status).send({ error: status >= 500 ? 'internal error' : err.message });
      });

      // Agents pull the committed tests as a tarball; the commit id is the ETag so unchanged polls
      // cost nothing.
      registerRecordingAgent(api, db);

      // The team's certificate store: the CAs its agents trust (Settings, Certificates).
      api.get('/trust', async (req, reply) =>
        serveTrust(db, (req.agent as unknown as { org_id: string }).org_id, req, reply),
      );

      api.get('/tests', async (req, reply) => {
        const repo = await getRepo(
          orgTestsDir(cfg.testsDir, (req.agent as unknown as { org_slug: string }).org_slug),
        );
        const etag = `"${await repo.head()}"`;
        if (req.headers['if-none-match'] === etag) return reply.code(304).send();
        return reply
          .header('etag', etag)
          .type('application/gzip')
          .send(await repo.archive());
      });

      api.post('/heartbeat', async (req, reply) => {
        const b = (req.body ?? {}) as {
          version?: string;
          hostname?: string;
          name?: string;
          browser?: boolean;
        };
        // The echo responder (agent-to-agent tests): its port, and an address if the one this
        // request came from is not the one others should use. The reply carries the team's key.
        const echo = readEcho(req.body);
        const upd = await db.query(
          `UPDATE agents SET last_seen = now(), version = $2, hostname = $3, browser = $4, echo_port = $5, echo_address = $6, seen_ip = $7 WHERE id = $1
         RETURNING (SELECT echo_key FROM orgs WHERE id = agents.org_id) AS echo_key`,
          [
            req.agent!.id,
            String(b.version ?? '').slice(0, 40),
            String(b.hostname ?? '').slice(0, 200),
            b.browser === true,
            echo.port,
            echo.address,
            String(req.ip ?? '').slice(0, 64) || null,
          ],
        );
        // Where it runs: a cloud region it read from its provider, or coordinates it was given. A
        // place someone chose by hand in the interface is never replaced.
        const where = readReported(req.body);
        if (where.provider || where.region || where.place) {
          await db.query(
            `UPDATE agents SET provider = COALESCE($2, provider), region = COALESCE($3, region),
             lat = CASE WHEN $4::real IS NULL OR location_source = 'manual' THEN lat ELSE $4 END, lon = CASE WHEN $5::real IS NULL OR location_source = 'manual' THEN lon ELSE $5 END,
             location_label = CASE WHEN $4::real IS NULL OR location_source = 'manual' THEN location_label ELSE $6 END, location_source = CASE WHEN $4::real IS NULL OR location_source = 'manual' THEN location_source ELSE $7 END
           WHERE id = $1`,
            [
              req.agent!.id,
              where.provider,
              where.region,
              where.place?.lat ?? null,
              where.place?.lon ?? null,
              where.place?.label ?? null,
              where.place?.source ?? null,
            ],
          );
        }
        // the machine it runs on: reported with its first check-in and now and then after, kept as reported
        const sysinfo = parseSysinfo((req.body as { system?: unknown } | null)?.system);
        if (sysinfo)
          await db.query('UPDATE agents SET sysinfo = $2, sysinfo_at = now() WHERE id = $1', [
            req.agent!.id,
            JSON.stringify(sysinfo),
          ]);
        const health = parseHealth((req.body as { health?: unknown } | null)?.health);
        if (health)
          await db.query('UPDATE agents SET health = $2, health_at = now() WHERE id = $1', [
            req.agent!.id,
            JSON.stringify(health),
          ]);
        // An agent created without a name takes its server's name now, once; a later rename in the
        // interface sticks.
        // (the agent says what it would like to be called: AGENT_NAME, or its server's name plus
        // AGENT_INSTANCE, so several agents on one server stay apart)
        const host = String(b.name ?? '').trim() || String(b.hostname ?? '').trim();
        if (req.agent!.name_auto && host) {
          const name = await freeName(db, nameFromHost(host), req.agent!.id);
          await renameAgent(db, req.agent!.org_id, req.agent!.id, name, req.agent!.site);
        }
        // What this control plane understands, so an agent only uses what exists here (compressed
        // bodies, batched results).
        return reply.send({
          ok: true,
          enabled: req.agent!.enabled,
          features: ['gzip', 'batch', 'channel', 'lanes', 'additions'],
          echo_key: upd.rows[0]?.echo_key ?? '',
        });
      });

      /** Answers with jobs as soon as there are any, or after as long as the agent wants to wait with nothing (204). */
      const next = async (req: FastifyRequest, reply: FastifyReply, wanted: Wanted) => {
        const agent = req.agent!;
        if (!agent.enabled) return reply.code(403).send({ error: 'agent is disabled' });
        const { wait, room, many } = wanted;
        const deadline = Date.now() + wait * 1000;
        for (let lost = wanted.lost; ; lost = undefined) {
          // Subscribe before looking, so a job queued between the look and the wait wakes this request instead of being missed.
          const sub = deps.wake?.live
            ? deps.wake.subscribe(agent.id, wanted.lost?.question)
            : undefined;
          // An agent that hung up, or has asked anew since, is handed nothing: it would not read it.
          const over = () => reply.raw.destroyed || req.socket.destroyed || sub?.dropped === true;
          try {
            // (told to come back when it says an answer was lost, since that has not been looked at)
            if (closing) return reply.code(lost ? 503 : 204).send();
            const handed = await desk.ask({ agent, room, many, lost, over });
            const { jobs, record } = handed;
            if (record || jobs.length) {
              if (over()) {
                await desk.giveBack(agent, handed);
                return reply.code(204).send();
              }
              if (!many) return reply.send(record ? { record } : jobs[0]);
              return reply.send(record ? { jobs, record } : { jobs });
            }
            const left = deadline - Date.now();
            if (left <= 0) return reply.code(204).send();
            // Until a job is queued for it, or for as long as it wants to wait. Without notifications: a second, then look again.
            if (sub) await sub.wait(left);
            else await sleep(Math.min(1000, left));
            if (over()) return reply.code(204).send();
          } finally {
            sub?.cancel();
          }
        }
      };
      // A POST, because handing out a job is not something to repeat: when a connection breaks, HTTP clients and proxies send a GET once more
      // without a word to anybody, and the jobs in the first answer would wait until their leases run out.
      api.post('/jobs/next', { bodyLimit: 256 * 1024 }, (req, reply) =>
        next(req, reply, wantedOf(req.body)),
      );
      // How agents from before that ask.
      api.get('/jobs/next', (req, reply) =>
        next(req, reply, wantedByOlder(req.query as Record<string, unknown>)),
      );

      // Progress of an on-demand browser or API run, for the live page: the steps so far (a failed
      // one with its error) and, for a browser, the latest small picture of the page.
      api.post('/jobs/:jobId/live', { bodyLimit: 600 * 1024 }, async (req, reply) => {
        const agent = req.agent!;
        const id = Number((req.params as { jobId: string }).jobId);
        if (!Number.isSafeInteger(id) || id < 1)
          return reply.code(400).send({ error: 'jobId is a number' });
        const b = (req.body && typeof req.body === 'object' ? req.body : {}) as {
          steps?: unknown;
          frame?: unknown;
        };
        const steps = cleanLiveSteps(b.steps);
        const frame = jpegFromBase64(b.frame, 500_000);
        if (steps === null && frame === null) return reply.code(204).send();
        const ok = await storeLive(db, agent.id, id, steps, frame);
        return reply.code(ok ? 204 : 404).send();
      });

      // Whether someone has this run's live page open right now. The agent asks every few seconds while a scheduled run goes and streams its
      // steps and pictures only while the answer is yes.
      api.get('/jobs/:jobId/watched', async (req, reply) => {
        const agent = req.agent!;
        const id = Number((req.params as { jobId: string }).jobId);
        if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad job id' });
        const r = await db.query(
          `SELECT (manual OR watched_at > now() - interval '15 seconds') AS watched FROM jobs WHERE id = $1 AND agent_id = $2`,
          [id, agent.id],
        );
        return reply
          .header('cache-control', 'no-store')
          .send({ watched: r.rows[0]?.watched === true });
      });

      // Whether the person who started this on-demand test cancelled it. The agent asks every second or so while it runs and, when told yes,
      // stops the test and drops its result.
      api.get('/jobs/:jobId/cancelled', async (req, reply) => {
        const agent = req.agent!;
        const id = Number((req.params as { jobId: string }).jobId);
        if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad job id' });
        const r = await db.query(
          'SELECT cancelled_at IS NOT NULL AS cancelled FROM jobs WHERE id = $1 AND agent_id = $2',
          [id, agent.id],
        );
        return reply
          .header('cache-control', 'no-store')
          .send({ cancelled: r.rows[0]?.cancelled === true });
      });

      // An agent that has just started holds no jobs: whatever the control plane still shows as leased to it belongs to a process that is gone
      // (a crash, a killed container). Closing those lets its checks run again when they are next due instead of when each lease runs out.
      // They do not go back in the queue: one of them may be what stopped it.
      api.post('/jobs/release-all', async (req) => {
        const r = await db.query(
          `UPDATE jobs SET status = 'expired', finished_at = now() WHERE agent_id = $1 AND status = 'leased'`,
          [req.agent!.id],
        );
        return { released: r.rowCount ?? 0 };
      });

      // An agent that is stopping gives back a job it was handed and will not report. Only the agent that holds the lease can do it; an
      // answered or unknown job is left as it is.
      api.post('/jobs/:jobId/release', async (req, reply) => {
        const agent = req.agent!;
        const id = Number((req.params as { jobId: string }).jobId);
        if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad job id' });
        const r = await db.query(Q.release, [id, agent.id]);
        return { released: (r.rowCount ?? 0) > 0 };
      });

      api.post('/results', { bodyLimit: 10 * 1024 * 1024 }, async (req, reply) => {
        const agent = req.agent!;
        if (!agent.enabled) return reply.code(403).send({ error: 'agent is disabled' });
        const [out] = await takeIn(agent, [req.body]);
        if ('error' in out) return reply.code(out.status).send({ error: out.error });
        return reply.send({ ok: true, uid: out.uid });
      });

      // Several finished results at once, and what is added to runs that were reported before (runadditions.ts). Each is answered on its own:
      // 'ok' (stored, now or when it came before), 'invalid' (the run was cancelled, or the result is malformed: the agent drops it) or
      // 'retry' (a failure on our side: the agent keeps it and tries again). Without any results it only says that results can be sent.
      api.post('/results/batch', { bodyLimit: 16 * 1024 * 1024 }, async (req, reply) => {
        const agent = req.agent!;
        if (!agent.enabled) return reply.code(403).send({ error: 'agent is disabled' });
        const items = (req.body as { results?: unknown } | null)?.results;
        if (!Array.isArray(items)) return reply.code(400).send({ error: 'results must be a list' });
        if (items.length > MAX_BATCH)
          return reply.code(413).send({ error: `at most ${MAX_BATCH} results per request` });
        const out = await takeIn(agent, items);
        return reply.send({
          results: out.map((o, i) => {
            const job_id = (items[i] as { job_id?: unknown } | null)?.job_id;
            if (!('error' in o)) return { job_id, status: 'ok' };
            return { job_id, status: o.status < 500 ? 'invalid' : 'retry', error: o.error };
          }),
        });
      });

      /**
       * The pictures of a run have been compared. The alert rules look at a passed result of a check that compares pictures only now (see
       * pendingeval.ts). A picture that changed fails the run that took it, although its result was already accepted as passed.
       */
      const settleEvaluation = (agent: AgentRow, uid: string, visual: VisualRun | null) =>
        picturesCompared(
          deps,
          agent.org_id,
          uid,
          visual?.failRun ? cut(visualError(visual.failing), 1000) : null,
        );

      /** A job id is digits and nothing else ("1e3", "0x10" and "1.5" are not ids). */
      const plainJobId = (req: FastifyRequest): number | null => {
        const raw = (req.params as { jobId: string }).jobId;
        return /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : null;
      };

      api.post('/results/:jobId/artifacts', async (req, reply) => {
        const agent = req.agent!;
        const jobId = plainJobId(req);
        if (jobId === null) return reply.code(400).send({ error: 'jobId is a number' });
        const uid = `job-${jobId}`;
        const run = await db.query('SELECT 1 FROM runs WHERE uid = $1 AND agent_uuid = $2', [
          uid,
          agent.id,
        ]);
        if (!run.rowCount)
          return reply.code(404).send({ error: 'run not found (post the result first)' });

        const maxBytes = cfg.maxArtifactMb * 1024 * 1024;
        const store = evidenceFor(cfg);
        const tmp = await store.scratch();
        try {
          await extractLimited(req.body as NodeJS.ReadableStream, tmp, maxBytes, cfg.maxArtifactMb);
          const hasReport = fs.existsSync(path.join(tmp, 'html', 'index.html'));
          // Screenshots are compared with the check's baselines before the evidence is stored, so
          // the picture of what changed is stored with it.
          let visual: VisualRun | null = null;
          try {
            visual = await compareRunShots(db, uid, tmp);
          } catch (e) {
            console.error('visual comparison failed:', (e as Error).message);
          }
          await store.put(uid, tmp);
          await db.query('UPDATE runs SET report_path = $2, results_path = $3 WHERE uid = $1', [
            uid,
            hasReport ? `${uid}/html/index.html` : null,
            uid,
          ]);
          await settleEvaluation(req.agent!, uid, visual);
          return reply.send({
            ok: true,
            report: hasReport,
            ...(visual
              ? {
                  visual: visual.outcomes.map((o) => ({
                    name: o.name,
                    status: o.status,
                    diff_pct: o.diffPct ?? null,
                  })),
                }
              : {}),
          });
        } catch (e) {
          await fsp.rm(tmp, { recursive: true, force: true });
          if (e instanceof S3Error) throw new HttpError(502, 'evidence store: ' + e.message);
          throw e;
        }
      });

      // Evidence straight to the object store: the agent asks which links to use (`plan`), uploads each file to its link, then says it is done.
      // An agent or a control plane that does not know this uses the upload above.
      const ownRun = async (req: FastifyRequest, reply: FastifyReply) => {
        const id = plainJobId(req);
        if (id === null) {
          reply.code(400).send({ error: 'jobId is a number' });
          return null;
        }
        const uid = `job-${id}`;
        const run = await db.query('SELECT 1 FROM runs WHERE uid = $1 AND agent_uuid = $2', [
          uid,
          req.agent!.id,
        ]);
        if (!run.rowCount) {
          reply.code(404).send({ error: 'run not found (post the result first)' });
          return null;
        }
        return uid;
      };
      const plain = (e: unknown, reply: FastifyReply) => {
        if (e instanceof PlanError) return reply.code(e.status).send({ error: e.message });
        if (e instanceof S3Error) throw new HttpError(502, 'evidence store: ' + e.message);
        throw e;
      };

      api.post('/results/:jobId/artifacts/plan', async (req, reply) => {
        const uid = await ownRun(req, reply);
        if (!uid) return;
        const s3 = cfg.s3DirectUpload ? objectClient(cfg) : null;
        if (!s3) return reply.send({ direct: false });
        try {
          const files = readPlan(req.body, cfg.maxArtifactMb * 1024 * 1024);
          return reply.send({ direct: true, uploads: await issueLinks(s3, uid, files) });
        } catch (e) {
          return plain(e, reply);
        }
      });

      api.post('/results/:jobId/artifacts/done', async (req, reply) => {
        const uid = await ownRun(req, reply);
        if (!uid) return;
        const s3 = cfg.s3DirectUpload ? objectClient(cfg) : null;
        if (!s3) return reply.code(404).send({ error: 'direct upload is not on' });
        let scratch = '';
        try {
          const files = readPlan(req.body, cfg.maxArtifactMb * 1024 * 1024);
          const missing = await missingFiles(s3, uid, files);
          if (missing.length)
            return reply
              .code(409)
              .send({ error: 'not every file arrived', missing: missing.slice(0, 20) });
          const hasReport = files.some((f) => f.name === 'html/index.html');
          let visual: VisualRun | null = null;
          const wants = (
            await db.query(
              `SELECT c.config->'visual' AS v FROM runs r JOIN checks c ON c.id = r.check_id WHERE r.uid = $1`,
              [uid],
            )
          ).rows[0]?.v;
          if (wants) {
            // the comparison reads the pictures from a folder; what it writes beside them (the picture of the changes) goes to the store
            scratch = await evidenceFor(cfg).scratch();
            await fetchPictures(s3, uid, files, scratch, MAX_SHOT_BYTES);
            try {
              visual = await compareRunShots(db, uid, scratch);
            } catch (e) {
              console.error('visual comparison failed:', (e as Error).message);
            }
            const planned = new Set(files.map((f) => f.name));
            for (const f of await walk(scratch))
              if (!planned.has(f.name))
                await s3.put(
                  `${uid}/${f.name}`,
                  await fsp.readFile(path.join(scratch, f.name)),
                  contentType(f.name),
                );
          }
          await db.query('UPDATE runs SET report_path = $2, results_path = $3 WHERE uid = $1', [
            uid,
            hasReport ? `${uid}/html/index.html` : null,
            uid,
          ]);
          await settleEvaluation(req.agent!, uid, visual);
          return reply.send({
            ok: true,
            report: hasReport,
            ...(visual
              ? {
                  visual: visual.outcomes.map((o) => ({
                    name: o.name,
                    status: o.status,
                    diff_pct: o.diffPct ?? null,
                  })),
                }
              : {}),
          });
        } catch (e) {
          return plain(e, reply);
        } finally {
          if (scratch) await fsp.rm(scratch, { recursive: true, force: true });
        }
      });
    },
    { prefix: '/api/v1/agent' },
  );
}
