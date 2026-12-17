-- Database-enforced team isolation (row-level security).
--
-- The control plane already filters every query by the active team. This is a second layer under it: while
-- serving a signed-in request the app runs as the role vantageprobe_app with app.org_id set to the active team,
-- and Postgres itself then hides every other team's rows from that role, whatever the SQL says. A route that
-- forgets its WHERE org_id = ... sees only its own team's data instead of everyone's.
--
-- Scheduler, migrations, sign-in and the public status pages run as the connecting role (which bypasses these
-- policies). If this role cannot create roles, the migration warns and the app runs on the query filters alone.
CREATE FUNCTION app_org() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.org_id', true), '')::uuid $$;

DO $mig$
DECLARE
  t text;
  r record;
BEGIN
  BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
      -- roles belong to the whole server, not one database: another database migrating at the same moment can create it between the check and here
      BEGIN
        CREATE ROLE vantageprobe_app NOLOGIN;
      EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
      END;
    END IF;
    EXECUTE format('GRANT vantageprobe_app TO %I', current_user);
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE WARNING 'row-level security is NOT active: % may not create or grant roles. Run this migration as a role that can, or ignore if query-level isolation is enough.', current_user;
    RETURN;
  END;

  GRANT USAGE ON SCHEMA public TO vantageprobe_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO vantageprobe_app;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO vantageprobe_app;
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO vantageprobe_app;
  -- Tables created by later migrations: the role can use them, and test/rls.test.ts fails if one that holds team data has no policy.
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO vantageprobe_app;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO vantageprobe_app;

  -- Tables that carry org_id.
  FOREACH t IN ARRAY ARRAY['agents', 'checks', 'alert_channels', 'alert_rules', 'maintenance_windows', 'runs', 'alert_events', 'api_tokens', 'secrets', 'status_pages'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY team_isolation ON %I TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org())', t);
  END LOOP;

  -- Tables that belong to a row of one of the above: visible exactly when their parent is (the parent's own policy applies inside the EXISTS).
  FOR r IN SELECT * FROM (VALUES
      ('check_agents', 'check_id', 'checks', 'id'), ('check_sites', 'check_id', 'checks', 'id'), ('jobs', 'check_id', 'checks', 'id'),
      ('alert_state', 'rule_id', 'alert_rules', 'id'),
      ('run_steps', 'run_uid', 'runs', 'uid'), ('page_perf', 'run_uid', 'runs', 'uid'), ('hops', 'run_uid', 'runs', 'uid'), ('run_requests', 'run_uid', 'runs', 'uid'),
      ('status_page_components', 'page_id', 'status_pages', 'id')
    ) AS v(child, col, parent, pcol) LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', r.child);
    EXECUTE format('CREATE POLICY team_isolation ON %I TO vantageprobe_app USING (EXISTS (SELECT 1 FROM %I p WHERE p.%I = %I.%I)) WITH CHECK (EXISTS (SELECT 1 FROM %I p WHERE p.%I = %I.%I))',
                   r.child, r.parent, r.pcol, r.child, r.col, r.parent, r.pcol, r.child, r.col);
  END LOOP;
END
$mig$;
