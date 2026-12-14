-- Partition runs by month. A time-range query touches only the months it needs, indexes stay small, and retention drops whole
-- months instead of deleting millions of rows. The table keeps its name and columns; only the primary key becomes (uid, ts),
-- which Postgres requires of a partitioned table. A run's uid is still unique in practice: it is "job-<id>", written once when the job completes.
--
-- The child tables (run_steps, page_perf, hops, run_requests) can no longer reference runs(uid) with a foreign key, so a trigger removes
-- their rows when a run is deleted, and retention clears a month's children in one statement before dropping that month.
-- This copies existing rows inside the migration: for a very large table, run it in a quiet period.

DO $drop$
DECLARE r record;
BEGIN
  FOR r IN SELECT conrelid::regclass AS tbl, conname FROM pg_constraint WHERE contype = 'f' AND confrelid = 'runs'::regclass LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END
$drop$;

ALTER TABLE runs RENAME TO runs_old;
ALTER INDEX runs_pkey          RENAME TO runs_old_pkey;
ALTER INDEX runs_check_ts_idx  RENAME TO runs_old_check_ts_idx;
ALTER INDEX runs_org_ts_idx    RENAME TO runs_old_org_ts_idx;
ALTER INDEX runs_site_ts_idx   RENAME TO runs_old_site_ts_idx;
ALTER INDEX runs_test_ts_idx   RENAME TO runs_old_test_ts_idx;
ALTER INDEX runs_ts_idx        RENAME TO runs_old_ts_idx;
DROP TRIGGER runs_org ON runs_old;
ALTER TABLE runs_old DROP CONSTRAINT runs_agent_uuid_fkey;
ALTER TABLE runs_old DROP CONSTRAINT runs_check_id_fkey;

CREATE TABLE runs (LIKE runs_old INCLUDING DEFAULTS) PARTITION BY RANGE (ts);
ALTER TABLE runs ADD CONSTRAINT runs_pkey PRIMARY KEY (uid, ts);
ALTER TABLE runs ADD CONSTRAINT runs_agent_uuid_fkey FOREIGN KEY (agent_uuid) REFERENCES agents (id) ON DELETE SET NULL;
ALTER TABLE runs ADD CONSTRAINT runs_check_id_fkey   FOREIGN KEY (check_id)   REFERENCES checks (id) ON DELETE SET NULL;
CREATE INDEX runs_uid_idx        ON runs (uid);
CREATE INDEX runs_check_ts_idx   ON runs (check_id, ts DESC);
CREATE INDEX runs_org_ts_idx     ON runs (org_id, ts DESC);
CREATE INDEX runs_site_ts_idx    ON runs (agent_site, ts DESC);
CREATE INDEX runs_test_ts_idx    ON runs (test_id, ts DESC);
CREATE INDEX runs_ts_idx         ON runs (ts DESC);
CREATE TRIGGER runs_org BEFORE INSERT ON runs FOR EACH ROW EXECUTE FUNCTION runs_set_org();

-- Rows outside every monthly partition (a skewed agent clock, a backfill) land here instead of being refused.
CREATE TABLE runs_default PARTITION OF runs DEFAULT;

-- One monthly partition, with the same row-level security as the parent (so the guard test and direct access stay covered).
CREATE FUNCTION runs_ensure_partition(m date) RETURNS text LANGUAGE plpgsql AS $f$
DECLARE
  first timestamptz := make_timestamptz(extract(year FROM m)::int, extract(month FROM m)::int, 1, 0, 0, 0, 'UTC');
  name text := 'runs_p' || to_char(m, 'YYYYMM');
BEGIN
  IF to_regclass(name) IS NOT NULL THEN RETURN name; END IF;
  BEGIN
    EXECUTE format('CREATE TABLE %I PARTITION OF runs FOR VALUES FROM (%L) TO (%L)', name, first, ((first AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC');
  EXCEPTION WHEN check_violation THEN
    RETURN NULL;   -- rows for that month already sit in the default partition; they stay readable there
  END;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO vantageprobe_app', name);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('CREATE POLICY team_isolation ON %I TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org())', name);
  END IF;
  RETURN name;
END $f$;

DO $mig$
DECLARE d date; lo date;
BEGIN
  lo := date_trunc('month', LEAST((SELECT min(ts) FROM runs_old), now() - interval '1 month') AT TIME ZONE 'UTC')::date;
  FOR d IN SELECT generate_series(lo, (date_trunc('month', now() AT TIME ZONE 'UTC') + interval '2 months')::date, interval '1 month')::date LOOP
    PERFORM runs_ensure_partition(d);
  END LOOP;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON runs, runs_default TO vantageprobe_app;
    ALTER TABLE runs ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON runs TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
    ALTER TABLE runs_default ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON runs_default TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;

-- The detail tables' policies look at their run row; they must point at the new table, not the one being dropped.
DROP POLICY IF EXISTS team_isolation ON run_steps;
DROP POLICY IF EXISTS team_isolation ON page_perf;
DROP POLICY IF EXISTS team_isolation ON hops;
DROP POLICY IF EXISTS team_isolation ON run_requests;

INSERT INTO runs SELECT * FROM runs_old;
DROP TABLE runs_old;

DO $pol$
DECLARE t text;
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    FOREACH t IN ARRAY ARRAY['run_steps', 'page_perf', 'hops', 'run_requests'] LOOP
      EXECUTE format('CREATE POLICY team_isolation ON %I TO vantageprobe_app USING (EXISTS (SELECT 1 FROM runs p WHERE p.uid = %I.run_uid)) WITH CHECK (EXISTS (SELECT 1 FROM runs p WHERE p.uid = %I.run_uid))', t, t, t);
    END LOOP;
  END IF;
END
$pol$;

-- What the foreign keys used to do. SECURITY DEFINER: the run row is already gone, so the children's own policy (which looks at the run) would hide them.
CREATE FUNCTION runs_delete_children() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $f$
BEGIN
  DELETE FROM run_steps    WHERE run_uid = OLD.uid;
  DELETE FROM page_perf    WHERE run_uid = OLD.uid;
  DELETE FROM hops         WHERE run_uid = OLD.uid;
  DELETE FROM run_requests WHERE run_uid = OLD.uid;
  RETURN OLD;
END $f$;
CREATE TRIGGER runs_children AFTER DELETE ON runs FOR EACH ROW EXECUTE FUNCTION runs_delete_children();
