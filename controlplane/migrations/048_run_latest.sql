-- The latest run of every (check, agent) pair, kept as one small row each.
--
-- The overview, the status pages, the "who else is failing" explanation and the check page all ask "what did each agent last see?".
-- Answering that from the runs table means walking the whole retention window (millions of rows on a large installation) on every
-- page view. This table is written once per result, so those questions cost one row per pair no matter how much history exists.
CREATE TABLE run_latest (
    check_id      uuid        NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
    agent_uuid    uuid        NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
    org_id        uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    uid           text        NOT NULL,
    ts            timestamptz NOT NULL,
    status        text        NOT NULL,
    error         text,
    duration_ms   integer,
    dest_loss_pct real,
    agent_name    text        NOT NULL,
    agent_site    text,
    maintenance   boolean     NOT NULL DEFAULT false,
    PRIMARY KEY (check_id, agent_uuid)
);
CREATE INDEX run_latest_org ON run_latest (org_id, ts DESC);

INSERT INTO run_latest (check_id, agent_uuid, org_id, uid, ts, status, error, duration_ms, dest_loss_pct, agent_name, agent_site, maintenance)
    SELECT DISTINCT ON (r.check_id, r.agent_uuid) r.check_id, r.agent_uuid, r.org_id, r.uid, r.ts, r.status, r.error, r.duration_ms, r.dest_loss_pct,
           r.agent_id, r.agent_site, COALESCE(r.maintenance, false)
      FROM runs r WHERE r.check_id IS NOT NULL AND r.agent_uuid IS NOT NULL
     ORDER BY r.check_id, r.agent_uuid, r.ts DESC;

-- Kept by triggers on runs, so every writer (ingest, heartbeats, the demo data, an administrator's SQL) is covered and nothing can forget it.
CREATE FUNCTION run_latest_ins() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    INSERT INTO run_latest (check_id, agent_uuid, org_id, uid, ts, status, error, duration_ms, dest_loss_pct, agent_name, agent_site, maintenance)
        SELECT DISTINCT ON (n.check_id, n.agent_uuid) n.check_id, n.agent_uuid, n.org_id, n.uid, n.ts, n.status, n.error, n.duration_ms, n.dest_loss_pct,
               n.agent_id, n.agent_site, COALESCE(n.maintenance, false)
          FROM new_runs n WHERE n.check_id IS NOT NULL AND n.agent_uuid IS NOT NULL
         ORDER BY n.check_id, n.agent_uuid, n.ts DESC
        ON CONFLICT (check_id, agent_uuid) DO UPDATE SET org_id = EXCLUDED.org_id, uid = EXCLUDED.uid, ts = EXCLUDED.ts, status = EXCLUDED.status, error = EXCLUDED.error,
            duration_ms = EXCLUDED.duration_ms, dest_loss_pct = EXCLUDED.dest_loss_pct, agent_name = EXCLUDED.agent_name, agent_site = EXCLUDED.agent_site,
            maintenance = EXCLUDED.maintenance
          WHERE run_latest.ts <= EXCLUDED.ts;
    RETURN NULL;
END $$;
CREATE TRIGGER run_latest_ins AFTER INSERT ON runs REFERENCING NEW TABLE AS new_runs FOR EACH STATEMENT EXECUTE FUNCTION run_latest_ins();

-- A result that is corrected afterwards (status, error, time) is corrected here too, when it is the latest one.
CREATE FUNCTION run_latest_upd() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    UPDATE run_latest SET status = NEW.status, error = NEW.error, duration_ms = NEW.duration_ms, dest_loss_pct = NEW.dest_loss_pct, maintenance = COALESCE(NEW.maintenance, false)
     WHERE check_id = NEW.check_id AND agent_uuid = NEW.agent_uuid AND uid = NEW.uid;
    RETURN NULL;
END $$;
CREATE TRIGGER run_latest_upd AFTER UPDATE OF status, error, duration_ms, dest_loss_pct, maintenance ON runs FOR EACH ROW EXECUTE FUNCTION run_latest_upd();

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON run_latest TO vantageprobe_app;
    ALTER TABLE run_latest ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON run_latest TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
