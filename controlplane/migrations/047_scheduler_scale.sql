-- Scheduling that costs what is due, not what exists.
--
-- Until now every second the scheduler joined every check with every agent and looked each pair up in the whole job history, so its
-- cost grew with checks x agents and with how long jobs were kept. These tables remember when each (check, agent) pair, and each
-- site-targeted check, is next due, so a tick reads only the rows that are due (an index range) and never the history.
--
-- pair_last is kept up to date by a trigger on jobs, so jobs stays the single record of what was scheduled: anything that inserts a
-- job, or moves its scheduled_for, updates the due time with it.

CREATE TABLE pair_last (
    check_id  uuid        NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
    agent_id  uuid        NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
    last_at   timestamptz NOT NULL,
    next_due  timestamptz NOT NULL,
    PRIMARY KEY (check_id, agent_id)
);
CREATE INDEX pair_last_due ON pair_last (next_due);
CREATE INDEX pair_last_agent ON pair_last (agent_id);

ALTER TABLE check_sites ADD COLUMN next_due timestamptz NOT NULL DEFAULT '-infinity';
CREATE INDEX check_sites_due ON check_sites (next_due) WHERE NOT every_agent;

-- Which (check, agent) pairs should run, by the three ways a check picks its agents. Each branch is an ordinary join, so the pairs
-- are found by walking the assignments, not by testing every check against every agent.
CREATE VIEW eligible_pairs AS
    SELECT c.id AS check_id, a.id AS agent_id
      FROM checks c JOIN agents a ON a.enabled AND a.org_id = c.org_id
     WHERE c.enabled AND c.type <> 'heartbeat' AND c.all_agents AND (c.type <> 'browser' OR a.browser)
    UNION
    SELECT c.id, a.id
      FROM check_agents ca JOIN checks c ON c.id = ca.check_id JOIN agents a ON a.id = ca.agent_id AND a.enabled AND a.org_id = c.org_id
     WHERE c.enabled AND c.type <> 'heartbeat' AND (c.type <> 'browser' OR a.browser)
    UNION
    SELECT c.id, a.id
      FROM check_sites cs JOIN checks c ON c.id = cs.check_id JOIN agents a ON a.site = cs.site AND a.enabled AND a.org_id = c.org_id
     WHERE cs.every_agent AND c.enabled AND c.type <> 'heartbeat' AND (c.type <> 'browser' OR a.browser);

-- New jobs update the due times in one set-based statement (cheap for the scheduler's batches, and for the first walk of a large
-- installation). Moving a job's scheduled_for is rare (pulling a run forward) and handled row by row.
CREATE FUNCTION jobs_track_ins() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    INSERT INTO pair_last (check_id, agent_id, last_at, next_due)
        SELECT n.check_id, n.agent_id, max(n.scheduled_for), max(n.scheduled_for) + make_interval(secs => c.interval_seconds)
          FROM new_jobs n JOIN checks c ON c.id = n.check_id GROUP BY n.check_id, n.agent_id, c.interval_seconds
        ON CONFLICT (check_id, agent_id) DO UPDATE SET last_at = EXCLUDED.last_at, next_due = EXCLUDED.next_due;
    UPDATE check_sites cs SET next_due = s.due
      FROM (SELECT n.check_id, a.site, max(n.scheduled_for) + make_interval(secs => c.interval_seconds) AS due
              FROM new_jobs n JOIN checks c ON c.id = n.check_id JOIN agents a ON a.id = n.agent_id
             GROUP BY n.check_id, a.site, c.interval_seconds) s
     WHERE cs.check_id = s.check_id AND cs.site = s.site AND NOT cs.every_agent;
    RETURN NULL;
END $$;
CREATE TRIGGER jobs_track_ins AFTER INSERT ON jobs REFERENCING NEW TABLE AS new_jobs FOR EACH STATEMENT EXECUTE FUNCTION jobs_track_ins();

CREATE FUNCTION jobs_track_upd() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    due timestamptz;
BEGIN
    SELECT NEW.scheduled_for + make_interval(secs => interval_seconds) INTO due FROM checks WHERE id = NEW.check_id;
    IF due IS NULL THEN RETURN NULL; END IF;
    INSERT INTO pair_last (check_id, agent_id, last_at, next_due) VALUES (NEW.check_id, NEW.agent_id, NEW.scheduled_for, due)
        ON CONFLICT (check_id, agent_id) DO UPDATE SET last_at = EXCLUDED.last_at, next_due = EXCLUDED.next_due;
    UPDATE check_sites SET next_due = due
     WHERE check_id = NEW.check_id AND NOT every_agent AND site = (SELECT site FROM agents WHERE id = NEW.agent_id);
    RETURN NULL;
END $$;
CREATE TRIGGER jobs_track_upd AFTER UPDATE OF scheduled_for ON jobs FOR EACH ROW WHEN (OLD.scheduled_for IS DISTINCT FROM NEW.scheduled_for) EXECUTE FUNCTION jobs_track_upd();

-- A changed interval moves the due times with it, so a shorter interval takes effect now rather than after the old one runs out.
CREATE FUNCTION checks_interval_changed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    UPDATE pair_last SET next_due = last_at + make_interval(secs => NEW.interval_seconds) WHERE check_id = NEW.id;
    UPDATE check_sites cs SET next_due = COALESCE((SELECT max(pl.last_at) FROM pair_last pl JOIN agents a ON a.id = pl.agent_id
                                                    WHERE pl.check_id = NEW.id AND a.site = cs.site), '-infinity'::timestamptz) + make_interval(secs => NEW.interval_seconds)
     WHERE cs.check_id = NEW.id AND NOT cs.every_agent;
    RETURN NULL;
END $$;
CREATE TRIGGER checks_interval_changed AFTER UPDATE OF interval_seconds ON checks FOR EACH ROW WHEN (OLD.interval_seconds IS DISTINCT FROM NEW.interval_seconds) EXECUTE FUNCTION checks_interval_changed();

-- Existing installations: seed from the job history so nothing becomes due all at once.
INSERT INTO pair_last (check_id, agent_id, last_at, next_due)
    SELECT j.check_id, j.agent_id, max(j.scheduled_for), max(j.scheduled_for) + make_interval(secs => c.interval_seconds)
      FROM jobs j JOIN checks c ON c.id = j.check_id GROUP BY j.check_id, j.agent_id, c.interval_seconds;
UPDATE check_sites cs SET next_due = s.due FROM (
    SELECT pl.check_id, a.site, max(pl.next_due) AS due FROM pair_last pl JOIN agents a ON a.id = pl.agent_id GROUP BY pl.check_id, a.site) s
 WHERE s.check_id = cs.check_id AND s.site = cs.site AND NOT cs.every_agent;

-- Freeing stuck jobs looks only at what is open.
CREATE INDEX jobs_leased ON jobs (lease_expires) WHERE status = 'leased';

-- Anything that can create a pair that has never run (a new or re-enabled check or agent, a changed assignment, an agent that gained
-- browser capability or moved site) bumps this counter, so the scheduler walks the assignments when something changed, not every few
-- seconds. (It still walks once a minute as a safety net.)
CREATE TABLE sched_gen (id int PRIMARY KEY DEFAULT 1 CHECK (id = 1), gen bigint NOT NULL DEFAULT 0);
INSERT INTO sched_gen VALUES (1, 0);
CREATE FUNCTION sched_bump() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN UPDATE sched_gen SET gen = gen + 1; RETURN NULL; END $$;
CREATE TRIGGER sched_bump_ins AFTER INSERT OR DELETE ON checks FOR EACH STATEMENT EXECUTE FUNCTION sched_bump();
CREATE TRIGGER sched_bump_upd AFTER UPDATE OF enabled, type, all_agents, org_id ON checks FOR EACH STATEMENT EXECUTE FUNCTION sched_bump();
CREATE TRIGGER sched_bump_ins AFTER INSERT OR DELETE ON agents FOR EACH STATEMENT EXECUTE FUNCTION sched_bump();
CREATE TRIGGER sched_bump_upd AFTER UPDATE OF enabled, browser, site, org_id ON agents FOR EACH STATEMENT EXECUTE FUNCTION sched_bump();
CREATE TRIGGER sched_bump_ins AFTER INSERT OR DELETE ON check_agents FOR EACH STATEMENT EXECUTE FUNCTION sched_bump();
CREATE TRIGGER sched_bump_upd AFTER UPDATE OF check_id, agent_id ON check_agents FOR EACH STATEMENT EXECUTE FUNCTION sched_bump();
-- (next_due is written by the scheduler itself and must not count as a change)
CREATE TRIGGER sched_bump_ins AFTER INSERT OR DELETE ON check_sites FOR EACH STATEMENT EXECUTE FUNCTION sched_bump();
CREATE TRIGGER sched_bump_upd AFTER UPDATE OF site, every_agent ON check_sites FOR EACH STATEMENT EXECUTE FUNCTION sched_bump();
