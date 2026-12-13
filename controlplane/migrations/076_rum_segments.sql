-- Real-user monitoring: what kind of browser and system a visit came from (only the family, never a user agent), how long the page took to load,
-- and the JavaScript errors people hit, grouped by message.
ALTER TABLE rum_views
    ADD COLUMN browser text,                          -- Chrome, Safari, Firefox, Edge, Samsung Internet, Opera or Other
    ADD COLUMN os      text,                          -- Windows, macOS, iOS, Android, Linux, ChromeOS or Other
    ADD COLUMN load_ms integer,                       -- the page's load event
    ADD COLUMN errors  smallint NOT NULL DEFAULT 0;   -- JavaScript errors during the visit

CREATE TABLE rum_errors (
    site_id uuid        NOT NULL REFERENCES rum_sites (id) ON DELETE CASCADE,
    org_id  uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    ts      timestamptz NOT NULL DEFAULT now(),
    page    text        NOT NULL,
    browser text,
    message text        NOT NULL
);
CREATE INDEX rum_errors_site_ts ON rum_errors (site_id, ts DESC);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON rum_errors TO vantageprobe_app;
    ALTER TABLE rum_errors ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON rum_errors TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
