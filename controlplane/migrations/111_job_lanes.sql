-- Jobs are handed out many at a time (see leasing.ts), and picking them reads one index, however long the queue is.
--
-- A job says itself which team it belongs to and which lane it waits in, so neither picking it nor the team policy has to look at its check:
--   check    a scheduled check, other than a browser test
--   browser  a browser test, scheduled or started by a person: an agent runs one at a time
--   manual   a check a person started: it has slots of its own and never waits behind the scheduled ones
-- Only the open jobs are filled in here. The finished ones, kept for a day, stay as they are; the policy below looks at their check instead.
ALTER TABLE jobs ADD COLUMN org_id uuid, ADD COLUMN lane text CHECK (lane IN ('check', 'browser', 'manual'));

-- For whoever queues a job without saying either: Run now, and a server of the version before during an upgrade. The scheduler says both.
CREATE FUNCTION jobs_place() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $f$
BEGIN
    SELECT c.org_id, CASE WHEN c.type = 'browser' THEN 'browser' WHEN NEW.manual THEN 'manual' ELSE 'check' END
      INTO NEW.org_id, NEW.lane FROM checks c WHERE c.id = NEW.check_id;
    RETURN NEW;
END $f$;
CREATE TRIGGER jobs_place BEFORE INSERT ON jobs
    FOR EACH ROW WHEN (NEW.org_id IS NULL OR NEW.lane IS NULL) EXECUTE FUNCTION jobs_place();

UPDATE jobs j SET org_id = c.org_id, lane = CASE WHEN c.type = 'browser' THEN 'browser' WHEN j.manual THEN 'manual' ELSE 'check' END
  FROM checks c WHERE c.id = j.check_id AND j.status IN ('pending', 'leased');

CREATE INDEX jobs_waiting ON jobs (agent_id, lane, manual DESC, scheduled_for) WHERE status = 'pending';
DROP INDEX jobs_pending;
-- What an agent is running was looked for by when its lease ends, among the running jobs of all agents.
DROP INDEX jobs_leased;
CREATE INDEX jobs_leased ON jobs (agent_id, lane) WHERE status = 'leased';

CREATE OR REPLACE FUNCTION jobs_changes_notify() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $f$
DECLARE
    r record;
BEGIN
    FOR r IN SELECT n.org_id, array_agg(DISTINCT n.check_id) AS ids FROM new_jobs n JOIN old_jobs o ON o.id = n.id
              WHERE o.status IS DISTINCT FROM n.status AND n.org_id IS NOT NULL GROUP BY n.org_id LOOP
        PERFORM changes_notify('j', r.org_id, r.ids);
    END LOOP;
    RETURN NULL;
END $f$;

-- Which folders of checks a person may see was worked out again for every row a query read. It is the same for all of them, so it is now
-- asked once per query: reading 5,000 stored runs takes 8 ms instead of 96. What anyone may see or write does not change.
DO $mig$
DECLARE
  t text;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN RETURN; END IF;

  ALTER POLICY team_isolation ON checks
    USING (org_id = app_org() AND ((SELECT app_groups()) IS NULL OR group_name = ANY ((SELECT app_groups())::text[])))
    WITH CHECK (org_id = app_org() AND ((SELECT app_groups()) IS NULL OR group_name = ANY ((SELECT app_groups())::text[])));
  ALTER POLICY team_isolation ON runs
    USING (org_id = app_org() AND ((SELECT app_groups()) IS NULL OR EXISTS (SELECT 1 FROM checks c WHERE c.id = runs.check_id)));
  FOREACH t IN ARRAY ARRAY['run_steps', 'page_perf', 'hops', 'run_requests', 'visual_results'] LOOP
    EXECUTE format('ALTER POLICY team_isolation ON %1$I USING (org_id = app_org() AND ((SELECT app_groups()) IS NULL
                      OR EXISTS (SELECT 1 FROM runs p WHERE p.uid = %1$I.run_uid AND p.ts = %1$I.ts)))', t);
  END LOOP;

  -- A job is seen by its team; someone limited to some folders sees it when they see its check. Writing one takes seeing its check, always.
  -- (A job without a team is one that was finished before this: a result that comes in late may still close it.)
  ALTER POLICY team_isolation ON jobs
    USING ((org_id = app_org() AND (SELECT app_groups()) IS NULL) OR EXISTS (SELECT 1 FROM checks p WHERE p.id = jobs.check_id))
    WITH CHECK ((org_id IS NULL OR org_id = app_org()) AND EXISTS (SELECT 1 FROM checks p WHERE p.id = jobs.check_id));
END
$mig$;
