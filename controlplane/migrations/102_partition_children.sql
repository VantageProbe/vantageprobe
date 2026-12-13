-- Partition the tables that grow with every run, real-user view and device sample, so retention drops whole partitions instead
-- of deleting rows, and time-range queries read only the partitions they need.
--
--  * The run detail tables (run_steps, page_perf, hops, run_requests, visual_results) follow runs: by month on the run's ts.
--    They gain org_id and ts (the run's), written by whoever writes the row, so their row-level security no longer looks the run
--    up for every row: org_id = app_org() is enough for a user who sees the whole team. A user limited to some folders still
--    needs the run (its check) to be visible, now found by its full key (uid, ts) in one partition.
--  * Real-user and device tables (rum_views, rum_errors, endpoint_samples, endpoint_app_minutes, endpoint_results) by day:
--    their retention is days, not months, so a day is the unit retention drops.
--
-- partition_plan names every partitioned table, its unit and its autovacuum settings; vantageprobe_ensure_partition creates a
-- partition from it with grants, row-level security and those settings (a partitioned parent cannot hold storage settings).
-- Existing rows are copied once inside this migration: on a very large install, run the upgrade in a quiet period.

CREATE TABLE partition_plan (
  parent text PRIMARY KEY,
  unit text NOT NULL CHECK (unit IN ('day', 'month')),
  storage text NOT NULL DEFAULT ''   -- reloptions given to each partition, e.g. 'autovacuum_vacuum_insert_scale_factor=0.05'
);

-- Append-mostly tables: vacuum after inserts (to keep the visibility map current for index-only scans) and analyze sooner than
-- the 10% default, since a partition is small and hot for its whole life. endpoint_app_minutes is upserted, so it also vacuums
-- for dead rows early.
INSERT INTO partition_plan (parent, unit, storage) VALUES
  ('runs',                 'month', 'autovacuum_vacuum_insert_scale_factor=0.05, autovacuum_analyze_scale_factor=0.02'),
  ('run_steps',            'month', 'autovacuum_vacuum_insert_scale_factor=0.05, autovacuum_analyze_scale_factor=0.02'),
  ('page_perf',            'month', 'autovacuum_vacuum_insert_scale_factor=0.05, autovacuum_analyze_scale_factor=0.02'),
  ('hops',                 'month', 'autovacuum_vacuum_insert_scale_factor=0.05, autovacuum_analyze_scale_factor=0.02'),
  ('run_requests',         'month', 'autovacuum_vacuum_insert_scale_factor=0.05, autovacuum_analyze_scale_factor=0.02'),
  ('visual_results',       'month', 'autovacuum_vacuum_scale_factor=0.05, autovacuum_analyze_scale_factor=0.05'),
  ('rum_views',            'day',   'autovacuum_vacuum_insert_scale_factor=0.1, autovacuum_analyze_scale_factor=0.05'),
  ('rum_errors',           'day',   'autovacuum_vacuum_insert_scale_factor=0.1, autovacuum_analyze_scale_factor=0.05'),
  ('endpoint_samples',     'day',   'autovacuum_vacuum_insert_scale_factor=0.1, autovacuum_analyze_scale_factor=0.05'),
  ('endpoint_app_minutes', 'day',   'autovacuum_vacuum_scale_factor=0.05, autovacuum_analyze_scale_factor=0.05'),
  ('endpoint_results',     'day',   'autovacuum_vacuum_insert_scale_factor=0.1, autovacuum_analyze_scale_factor=0.05');

-- The partition of parent that holds day d: <parent>_pYYYYMM for a month, <parent>_pYYYYMMDD for a day. Returns its name, or
-- NULL when rows for that range already sit in the default partition (they stay readable there; retention clears them).
CREATE FUNCTION vantageprobe_ensure_partition(parent text, d date) RETURNS text LANGUAGE plpgsql AS $f$
DECLARE
  plan partition_plan;
  lo timestamptz;
  hi timestamptz;
  name text;
BEGIN
  SELECT * INTO plan FROM partition_plan p WHERE p.parent = vantageprobe_ensure_partition.parent;
  IF NOT FOUND THEN RAISE EXCEPTION 'no partition plan for %', parent; END IF;
  lo := date_trunc(plan.unit, d::timestamp) AT TIME ZONE 'UTC';
  hi := ((lo AT TIME ZONE 'UTC') + ('1 ' || plan.unit)::interval) AT TIME ZONE 'UTC';
  name := parent || '_p' || to_char(lo AT TIME ZONE 'UTC', CASE plan.unit WHEN 'month' THEN 'YYYYMM' ELSE 'YYYYMMDD' END);
  IF to_regclass(name) IS NOT NULL THEN RETURN name; END IF;
  BEGIN
    EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)', name, parent, lo, hi);
  EXCEPTION WHEN check_violation THEN
    RETURN NULL;
  END;
  IF plan.storage <> '' THEN
    EXECUTE format('ALTER TABLE %I SET (%s)', name, plan.storage);
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO vantageprobe_app', name);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('CREATE POLICY team_isolation ON %I TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org())', name);
  END IF;
  RETURN name;
END $f$;

-- A run's month: runs and its detail tables together (migration 022's name, kept).
CREATE OR REPLACE FUNCTION runs_ensure_partition(m date) RETURNS text LANGUAGE plpgsql AS $f$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['run_steps', 'page_perf', 'hops', 'run_requests', 'visual_results'] LOOP
    IF to_regclass(t) IS NOT NULL AND EXISTS (SELECT FROM pg_partitioned_table WHERE partrelid = t::regclass) THEN
      PERFORM vantageprobe_ensure_partition(t, m);
    END IF;
  END LOOP;
  RETURN vantageprobe_ensure_partition('runs', m);
END $f$;

-- Existing runs partitions get the same storage settings as new ones.
DO $runs$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'runs'::regclass LOOP
    EXECUTE format('ALTER TABLE %I SET (%s)', r.relname, (SELECT storage FROM partition_plan WHERE parent = 'runs'));
  END LOOP;
END
$runs$;

-- Turns table t into a partitioned table of the same name, columns and defaults: key is its new primary key (which must hold ts; NULL for none),
-- idx its other indexes, fks its foreign keys. Rows are copied with the select given (which supplies org_id and ts for the
-- run detail tables).
CREATE FUNCTION pg_temp.repartition(t text, key text, idx text[], fks text[], copy text, policy text, writable text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE
  unit text := (SELECT pp.unit FROM partition_plan pp WHERE pp.parent = t);
  d date;
  s text;
  r record;
BEGIN
  FOR r IN SELECT conname FROM pg_constraint WHERE conrelid = t::regclass AND contype = 'f' LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', t, r.conname);
  END LOOP;
  FOR r IN SELECT policyname FROM pg_policies WHERE tablename = t LOOP
    EXECUTE format('DROP POLICY %I ON %I', r.policyname, t);
  END LOOP;
  FOR r IN SELECT tgname FROM pg_trigger WHERE tgrelid = t::regclass AND NOT tgisinternal LOOP
    EXECUTE format('DROP TRIGGER %I ON %I', r.tgname, t);
  END LOOP;
  EXECUTE format('ALTER TABLE %I RENAME TO %I', t, t || '_old');
  FOR r IN SELECT indexrelid::regclass::text AS ix FROM pg_index WHERE indrelid = (t || '_old')::regclass LOOP
    EXECUTE format('ALTER INDEX %I RENAME TO %I', r.ix, left(r.ix, 50) || '_old');
  END LOOP;
  EXECUTE format('CREATE TABLE %I (LIKE %I INCLUDING DEFAULTS INCLUDING CONSTRAINTS) PARTITION BY RANGE (ts)', t, t || '_old');
  IF key IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I PRIMARY KEY (%s)', t, t || '_pkey', key);
  END IF;
  FOREACH s IN ARRAY idx LOOP EXECUTE s; END LOOP;
  FOREACH s IN ARRAY fks LOOP EXECUTE s; END LOOP;
  EXECUTE format('CREATE TABLE %I PARTITION OF %I DEFAULT', t || '_default', t);
  EXECUTE format('ALTER TABLE %I SET (%s)', t || '_default', (SELECT storage FROM partition_plan WHERE parent = t));
  -- A partition for every month or day that holds rows (a run detail table has no ts of its own yet: its rows are as old as
  -- the runs), and for yesterday to a little ahead. Rows more than 400 days old go to the default partition.
  FOR d IN EXECUTE format(
    'SELECT DISTINCT date_trunc(%L, ts AT TIME ZONE ''UTC'')::date FROM %I WHERE ts > now() - interval ''400 days''',
    unit, CASE WHEN unit = 'month' THEN 'runs' ELSE t || '_old' END) LOOP
    PERFORM vantageprobe_ensure_partition(t, d);
  END LOOP;
  FOR d IN SELECT generate_series(current_date - 1, current_date + CASE unit WHEN 'month' THEN 62 ELSE 3 END, ('1 ' || unit)::interval)::date LOOP
    PERFORM vantageprobe_ensure_partition(t, d);
  END LOOP;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I, %I TO vantageprobe_app', t, t || '_default');
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY team_isolation ON %I TO vantageprobe_app USING (%s) WITH CHECK (%s)', t, policy, coalesce(writable, policy));
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t || '_default');
    EXECUTE format('CREATE POLICY team_isolation ON %I TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org())', t || '_default');
  END IF;
  EXECUTE copy;
  EXECUTE format('DROP TABLE %I', t || '_old');
END $f$;

-- The run detail tables: org_id and ts come from their run. Rows whose run is gone are left behind (nothing could read them).
ALTER TABLE run_steps    ADD COLUMN org_id uuid, ADD COLUMN ts timestamptz;
ALTER TABLE page_perf    ADD COLUMN org_id uuid, ADD COLUMN ts timestamptz;
ALTER TABLE hops         ADD COLUMN org_id uuid, ADD COLUMN ts timestamptz;
ALTER TABLE run_requests ADD COLUMN org_id uuid, ADD COLUMN ts timestamptz;
ALTER TABLE visual_results ADD COLUMN ts timestamptz;

DROP TRIGGER runs_children ON runs;
DROP FUNCTION runs_delete_children();

DO $children$
DECLARE
  t text;
  k text;
  -- A user limited to some folders sees a run's details only when they see the run.
  pol text := 'org_id = app_org() AND (app_groups() IS NULL OR EXISTS (SELECT 1 FROM runs p WHERE p.uid = %1$I.run_uid AND p.ts = %1$I.ts))';
  -- A detail row can only be written for a run you see, with that run's time: one lookup by the run's full key.
  chk text := 'org_id = app_org() AND EXISTS (SELECT 1 FROM runs p WHERE p.uid = %1$I.run_uid AND p.ts = %1$I.ts)';
BEGIN
  FOREACH t IN ARRAY ARRAY['run_steps', 'page_perf', 'hops', 'run_requests', 'visual_results'] LOOP
    k := CASE t WHEN 'run_steps' THEN 'step' WHEN 'page_perf' THEN 'page' WHEN 'hops' THEN 'hop' WHEN 'run_requests' THEN 'seq' ELSE 'name' END;
    PERFORM pg_temp.repartition(
      t,
      format('run_uid, %I, ts', k),
      CASE t WHEN 'visual_results' THEN ARRAY['CREATE INDEX visual_results_check ON visual_results (check_id, ts DESC)'] ELSE ARRAY[]::text[] END,
      CASE t WHEN 'visual_results' THEN ARRAY[
        'ALTER TABLE visual_results ADD CONSTRAINT visual_results_check_id_fkey FOREIGN KEY (check_id) REFERENCES checks (id) ON DELETE CASCADE',
        'ALTER TABLE visual_results ADD CONSTRAINT visual_results_org_id_fkey FOREIGN KEY (org_id) REFERENCES orgs (id) ON DELETE CASCADE'
      ] ELSE ARRAY[]::text[] END,
      format('INSERT INTO %1$I SELECT %2$s FROM %1$I_old c JOIN runs r ON r.uid = c.run_uid',
        t,
        (SELECT string_agg(CASE a.attname WHEN 'org_id' THEN 'r.org_id' WHEN 'ts' THEN 'r.ts' ELSE 'c.' || quote_ident(a.attname) END, ', ' ORDER BY a.attnum)
           FROM pg_attribute a WHERE a.attrelid = (t)::regclass AND a.attnum > 0 AND NOT a.attisdropped)),
      format(pol, t),
      format(chk, t));
    EXECUTE format('ALTER TABLE %I ALTER COLUMN org_id SET NOT NULL, ALTER COLUMN ts SET NOT NULL', t);
  END LOOP;
END
$children$;

-- What the foreign keys used to do: a deleted run takes its details. One statement per table for the whole delete, each
-- reading only the partitions of the deleted runs' months. SECURITY DEFINER: under a folder-limited user the children's
-- policy looks for the run, which is already gone.
CREATE FUNCTION runs_delete_children() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $f$
BEGIN
  DELETE FROM run_steps      c USING gone g WHERE c.run_uid = g.uid AND c.ts = g.ts;
  DELETE FROM page_perf      c USING gone g WHERE c.run_uid = g.uid AND c.ts = g.ts;
  DELETE FROM hops           c USING gone g WHERE c.run_uid = g.uid AND c.ts = g.ts;
  DELETE FROM run_requests   c USING gone g WHERE c.run_uid = g.uid AND c.ts = g.ts;
  DELETE FROM visual_results c USING gone g WHERE c.run_uid = g.uid AND c.ts = g.ts;
  RETURN NULL;
END $f$;
CREATE TRIGGER runs_children AFTER DELETE ON runs REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION runs_delete_children();

-- Real-user and device tables: they already carry org_id and ts, and their keys already hold ts.
SELECT pg_temp.repartition('rum_views', NULL,
  ARRAY['CREATE INDEX rum_views_site_ts ON rum_views (site_id, ts DESC)', 'CREATE INDEX rum_views_org_ts ON rum_views (org_id, ts DESC)'],
  ARRAY['ALTER TABLE rum_views ADD CONSTRAINT rum_views_org_id_fkey FOREIGN KEY (org_id) REFERENCES orgs (id) ON DELETE CASCADE',
        'ALTER TABLE rum_views ADD CONSTRAINT rum_views_site_id_fkey FOREIGN KEY (site_id) REFERENCES rum_sites (id) ON DELETE CASCADE'],
  'INSERT INTO rum_views SELECT * FROM rum_views_old', 'org_id = app_org()');

SELECT pg_temp.repartition('rum_errors', NULL,
  ARRAY['CREATE INDEX rum_errors_site_ts ON rum_errors (site_id, ts DESC)'],
  ARRAY['ALTER TABLE rum_errors ADD CONSTRAINT rum_errors_org_id_fkey FOREIGN KEY (org_id) REFERENCES orgs (id) ON DELETE CASCADE',
        'ALTER TABLE rum_errors ADD CONSTRAINT rum_errors_site_id_fkey FOREIGN KEY (site_id) REFERENCES rum_sites (id) ON DELETE CASCADE'],
  'INSERT INTO rum_errors SELECT * FROM rum_errors_old', 'org_id = app_org()');

SELECT pg_temp.repartition('endpoint_samples', 'endpoint_id, ts',
  ARRAY['CREATE INDEX endpoint_samples_org_ts ON endpoint_samples (org_id, ts DESC)'],
  ARRAY['ALTER TABLE endpoint_samples ADD CONSTRAINT endpoint_samples_endpoint_id_fkey FOREIGN KEY (endpoint_id) REFERENCES endpoints (id) ON DELETE CASCADE',
        'ALTER TABLE endpoint_samples ADD CONSTRAINT endpoint_samples_org_id_fkey FOREIGN KEY (org_id) REFERENCES orgs (id) ON DELETE CASCADE'],
  'INSERT INTO endpoint_samples SELECT * FROM endpoint_samples_old', 'org_id = app_org()');

SELECT pg_temp.repartition('endpoint_app_minutes', 'endpoint_id, domain, ts',
  ARRAY['CREATE INDEX endpoint_app_minutes_org ON endpoint_app_minutes (org_id, domain, ts DESC)'],
  ARRAY['ALTER TABLE endpoint_app_minutes ADD CONSTRAINT endpoint_app_minutes_endpoint_id_fkey FOREIGN KEY (endpoint_id) REFERENCES endpoints (id) ON DELETE CASCADE',
        'ALTER TABLE endpoint_app_minutes ADD CONSTRAINT endpoint_app_minutes_org_id_fkey FOREIGN KEY (org_id) REFERENCES orgs (id) ON DELETE CASCADE'],
  'INSERT INTO endpoint_app_minutes SELECT * FROM endpoint_app_minutes_old', 'org_id = app_org()');

SELECT pg_temp.repartition('endpoint_results', 'endpoint_id, test_id, ts',
  ARRAY['CREATE INDEX endpoint_results_test_ts ON endpoint_results (test_id, ts DESC)', 'CREATE INDEX endpoint_results_org_ts ON endpoint_results (org_id, ts DESC)'],
  ARRAY['ALTER TABLE endpoint_results ADD CONSTRAINT endpoint_results_endpoint_id_fkey FOREIGN KEY (endpoint_id) REFERENCES endpoints (id) ON DELETE CASCADE',
        'ALTER TABLE endpoint_results ADD CONSTRAINT endpoint_results_test_id_fkey FOREIGN KEY (test_id) REFERENCES endpoint_tests (id) ON DELETE CASCADE',
        'ALTER TABLE endpoint_results ADD CONSTRAINT endpoint_results_org_id_fkey FOREIGN KEY (org_id) REFERENCES orgs (id) ON DELETE CASCADE'],
  'INSERT INTO endpoint_results SELECT * FROM endpoint_results_old', 'org_id = app_org()');
