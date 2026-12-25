-- An agent reports a run the moment it is over. Tracing the network path takes some seconds more when the run failed or is the first one to its
-- host, so the path can follow (runadditions.ts): until then the run says that it is still to come.
--   path_pending   the agent is still measuring this run's network path. Null when the run came whole, and from the moment the path is there
ALTER TABLE runs ADD COLUMN path_pending boolean;
ALTER TABLE run_latest ADD COLUMN path_pending boolean;

CREATE OR REPLACE FUNCTION run_latest_ins() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $f$
BEGIN
    INSERT INTO run_latest (check_id, agent_uuid, org_id, uid, ts, status, error, duration_ms, dest_loss_pct, agent_name, agent_site, maintenance, path_pending)
        SELECT DISTINCT ON (n.check_id, n.agent_uuid) n.check_id, n.agent_uuid, n.org_id, n.uid, n.ts, n.status, n.error, n.duration_ms, n.dest_loss_pct,
               n.agent_id, n.agent_site, COALESCE(n.maintenance, false), n.path_pending
          FROM new_runs n WHERE n.check_id IS NOT NULL AND n.agent_uuid IS NOT NULL AND NOT COALESCE(n.manual, false)
         ORDER BY n.check_id, n.agent_uuid, n.ts DESC
        ON CONFLICT (check_id, agent_uuid) DO UPDATE SET org_id = EXCLUDED.org_id, uid = EXCLUDED.uid, ts = EXCLUDED.ts, status = EXCLUDED.status, error = EXCLUDED.error,
            duration_ms = EXCLUDED.duration_ms, dest_loss_pct = EXCLUDED.dest_loss_pct, agent_name = EXCLUDED.agent_name, agent_site = EXCLUDED.agent_site,
            maintenance = EXCLUDED.maintenance, path_pending = EXCLUDED.path_pending
          WHERE run_latest.ts <= EXCLUDED.ts;
    RETURN NULL;
END $f$;

CREATE OR REPLACE FUNCTION run_latest_upd() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $f$
BEGIN
    UPDATE run_latest SET status = NEW.status, error = NEW.error, duration_ms = NEW.duration_ms, dest_loss_pct = NEW.dest_loss_pct,
           maintenance = COALESCE(NEW.maintenance, false), path_pending = NEW.path_pending
     WHERE check_id = NEW.check_id AND agent_uuid = NEW.agent_uuid AND uid = NEW.uid;
    RETURN NULL;
END $f$;
DROP TRIGGER run_latest_upd ON runs;
CREATE TRIGGER run_latest_upd AFTER UPDATE OF status, error, duration_ms, dest_loss_pct, maintenance, path_pending ON runs
    FOR EACH ROW EXECUTE FUNCTION run_latest_upd();
