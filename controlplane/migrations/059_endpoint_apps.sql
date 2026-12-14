-- What people actually experience of the apps the team cares about, measured by the browser on their own device.
--
-- The team chooses the domains (the apps). The browser extension on a device only reports on those, and the browser asks the person before the extension
-- can see any of them. What is kept is one row per device, domain and minute: how many requests, how many failed, and how long the first byte and the
-- whole answer took. No address (only the domain), no page, no query, no cookie, no content.
CREATE TABLE endpoint_apps (
    org_id     uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    domain     text        NOT NULL,                  -- app.example.com, lowercase, no scheme or path
    label      text        NOT NULL DEFAULT '',       -- a name for it ("Payroll")
    created_by text        NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, domain)
);

CREATE TABLE endpoint_app_minutes (
    endpoint_id uuid        NOT NULL REFERENCES endpoints (id) ON DELETE CASCADE,
    org_id      uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    domain      text        NOT NULL,
    ts          timestamptz NOT NULL,                 -- the start of the minute
    requests    int         NOT NULL,
    errors      int         NOT NULL DEFAULT 0,       -- no answer, or an answer of 400 or more
    pages       int         NOT NULL DEFAULT 0,       -- page loads among the requests
    ttfb_p50    real,                                 -- milliseconds to the first byte
    ttfb_p95    real,
    total_p50   real,                                 -- milliseconds to the whole answer
    total_p95   real,
    bytes       bigint,
    PRIMARY KEY (endpoint_id, domain, ts)
);
CREATE INDEX endpoint_app_minutes_org ON endpoint_app_minutes (org_id, domain, ts DESC);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON endpoint_apps, endpoint_app_minutes TO vantageprobe_app;
    ALTER TABLE endpoint_apps ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON endpoint_apps TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
    ALTER TABLE endpoint_app_minutes ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON endpoint_app_minutes TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
