-- A runtime database role that is not the owner (database role split).
--
-- Until now the control plane connected as the role that owns the schema, which can do anything: drop tables, read every team's rows
-- (the owner is exempt from row-level security), and run any command if a bug ever lets SQL through. This migration prepares a
-- second way to run: connect as a plain login role that is a member of vantageprobe_system, and run migrations with a separate
-- owner connection (DATABASE_ADMIN_URL). The login role can read and write data, sees every team's rows only through the explicit
-- system_access policy below (the scheduler, sign-in and public pages need that), and drops to vantageprobe_app with the team set
-- for each signed-in request exactly as before. It cannot create or drop tables, alter the schema or touch other roles.
--
-- Creating the login role itself is left to whoever runs the database (docs/operations.md, "Running as a least-privileged role"): a
-- migration should not choose a password. Existing installs that keep connecting as the owner are not affected.
--
-- The two things the control plane did to the schema while running, creating and dropping partitions, become functions that run with
-- the owner's rights and accept only what retention needs.

DO $mig$
DECLARE
  r record;
BEGIN
  BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_system') THEN
      -- roles belong to the whole server, not one database: another database migrating at the same moment can create it between the check and here
      BEGIN
        CREATE ROLE vantageprobe_system NOLOGIN;
      EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
      END;
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE WARNING 'the runtime role split is not set up: % may not create roles. Run this migration as a role that can.', current_user;
    RETURN;
  END;

  GRANT USAGE ON SCHEMA public TO vantageprobe_system;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO vantageprobe_system;
  GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO vantageprobe_system;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO vantageprobe_system;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO vantageprobe_system;

  -- Every table with row-level security (the partitions included) lets the system role through. The team role (vantageprobe_app) keeps
  -- its own policy, and a login role that is a member of both only gets the team policy after it switches to vantageprobe_app.
  FOR r IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relrowsecurity LOOP
    IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname = 'public' AND tablename = r.relname AND policyname = 'system_access') THEN
      EXECUTE format('CREATE POLICY system_access ON %I TO vantageprobe_system USING (true) WITH CHECK (true)', r.relname);
    END IF;
  END LOOP;
END
$mig$;

-- Partitions created while running get the same access. These two functions run with the owner's rights (SECURITY DEFINER) so the
-- runtime role does not need to be able to create or drop tables itself.
CREATE OR REPLACE FUNCTION vantageprobe_ensure_partition(parent text, d date) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $f$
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
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_system') THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO vantageprobe_system', name);
    EXECUTE format('CREATE POLICY system_access ON %I TO vantageprobe_system USING (true) WITH CHECK (true)', name);
  END IF;
  RETURN name;
END $f$;

-- Drops one expired partition: only a time partition (name ends in _pYYYYMM or _pYYYYMMDD) of a table that partition_plan lists.
CREATE FUNCTION vantageprobe_drop_partition(name text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $f$
BEGIN
  IF name !~ '^[a-z_]+_p[0-9]{6}([0-9]{2})?$' OR NOT EXISTS (
       SELECT 1 FROM pg_inherits i
         JOIN pg_class c ON c.oid = i.inhrelid AND c.relnamespace = 'public'::regnamespace
         JOIN pg_class p ON p.oid = i.inhparent AND p.relnamespace = 'public'::regnamespace
        WHERE c.relname = name AND p.relname IN (SELECT pp.parent FROM partition_plan pp)) THEN
    RAISE EXCEPTION '% is not a time partition that can be dropped', name USING ERRCODE = 'invalid_parameter_value';
  END IF;
  EXECUTE format('DROP TABLE %I', name);
END $f$;
REVOKE EXECUTE ON FUNCTION vantageprobe_drop_partition(text) FROM PUBLIC;
DO $g$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_system') THEN
    GRANT EXECUTE ON FUNCTION vantageprobe_drop_partition(text) TO vantageprobe_system;
  END IF;
END $g$;
