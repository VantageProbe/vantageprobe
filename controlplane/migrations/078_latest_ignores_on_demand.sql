-- The latest result of a check, as the status page and the current state of each check read it, is the latest scheduled one. A test somebody started by hand
-- ("Run now") is an experiment: it is kept and listed with the runs, but it never counts toward alerts or availability, and it must not turn a check red.
CREATE OR REPLACE FUNCTION run_latest_ins() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    INSERT INTO run_latest (check_id, agent_uuid, org_id, uid, ts, status, error, duration_ms, dest_loss_pct, agent_name, agent_site, maintenance)
        SELECT DISTINCT ON (n.check_id, n.agent_uuid) n.check_id, n.agent_uuid, n.org_id, n.uid, n.ts, n.status, n.error, n.duration_ms, n.dest_loss_pct,
               n.agent_id, n.agent_site, COALESCE(n.maintenance, false)
          FROM new_runs n WHERE n.check_id IS NOT NULL AND n.agent_uuid IS NOT NULL AND NOT COALESCE(n.manual, false)
         ORDER BY n.check_id, n.agent_uuid, n.ts DESC
        ON CONFLICT (check_id, agent_uuid) DO UPDATE SET org_id = EXCLUDED.org_id, uid = EXCLUDED.uid, ts = EXCLUDED.ts, status = EXCLUDED.status, error = EXCLUDED.error,
            duration_ms = EXCLUDED.duration_ms, dest_loss_pct = EXCLUDED.dest_loss_pct, agent_name = EXCLUDED.agent_name, agent_site = EXCLUDED.agent_site,
            maintenance = EXCLUDED.maintenance
          WHERE run_latest.ts <= EXCLUDED.ts;
    RETURN NULL;
END $$;

-- Where an on-demand run is what a row holds now, the row goes back to the latest scheduled run of that check on that agent (or goes, if there is none).
WITH gone AS (
    DELETE FROM run_latest l USING runs r WHERE r.uid = l.uid AND r.manual RETURNING l.check_id, l.agent_uuid
)
INSERT INTO run_latest (check_id, agent_uuid, org_id, uid, ts, status, error, duration_ms, dest_loss_pct, agent_name, agent_site, maintenance)
    SELECT DISTINCT ON (r.check_id, r.agent_uuid) r.check_id, r.agent_uuid, r.org_id, r.uid, r.ts, r.status, r.error, r.duration_ms, r.dest_loss_pct,
           r.agent_id, r.agent_site, COALESCE(r.maintenance, false)
      FROM runs r JOIN gone g ON g.check_id = r.check_id AND g.agent_uuid = r.agent_uuid
     WHERE NOT COALESCE(r.manual, false)
     ORDER BY r.check_id, r.agent_uuid, r.ts DESC
    ON CONFLICT (check_id, agent_uuid) DO NOTHING;
