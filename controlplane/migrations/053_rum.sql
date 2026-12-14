-- Real-user monitoring: Core Web Vitals reported by the browsers of people who actually visit a site, kept beside what the browser checks measure.
--
-- A site has a public key that goes in the snippet. A report is only accepted from one of the site's allowed origins. Nothing that identifies a person is
-- stored: no address, no user agent, no cookie, and the page is stored as a path with no query, hash or numeric identifiers.
CREATE TABLE rum_sites (
    id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id     uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    name       text        NOT NULL,
    key        text        NOT NULL UNIQUE,
    origins    text[]      NOT NULL DEFAULT '{}',     -- host patterns: shop.example.com, shop.example.com:8443, *.example.com
    enabled    boolean     NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX rum_sites_name ON rum_sites (org_id, lower(name));

CREATE TABLE rum_views (
    site_id uuid        NOT NULL REFERENCES rum_sites (id) ON DELETE CASCADE,
    org_id  uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    ts      timestamptz NOT NULL DEFAULT now(),
    page    text        NOT NULL,
    device  text        NOT NULL,                      -- mobile, tablet or desktop
    nav     text,                                      -- navigate, reload, back_forward, prerender
    conn    text,                                      -- slow-2g, 2g, 3g, 4g
    lcp_ms  integer,
    fcp_ms  integer,
    ttfb_ms integer,
    inp_ms  integer,
    cls     real
);
CREATE INDEX rum_views_site_ts ON rum_views (site_id, ts DESC);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON rum_sites, rum_views TO vantageprobe_app;
    ALTER TABLE rum_sites ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON rum_sites TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
    ALTER TABLE rum_views ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON rum_views TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
