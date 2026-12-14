-- Endpoint agents: laptops and desktops that report what their user experiences, and the tests they run.
CREATE TABLE endpoint_enroll_tokens (
    id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id     uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    name       text        NOT NULL,
    token_hash text        NOT NULL UNIQUE,
    created_by text        NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used  timestamptz,
    revoked    boolean     NOT NULL DEFAULT false
);

CREATE TABLE endpoints (
    id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id       uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    hostname     text        NOT NULL,
    username     text,
    os           text,
    arch         text,
    version      text,
    token_hash   text        NOT NULL UNIQUE,
    group_name   text,
    public_ip    text,
    asn          int,
    isp          text,
    net_type     text,
    ssid         text,
    last_seen    timestamptz,
    created_at   timestamptz NOT NULL DEFAULT now(),
    enabled      boolean     NOT NULL DEFAULT true,
    enrolled_by  uuid        REFERENCES endpoint_enroll_tokens (id) ON DELETE SET NULL,
    interval_s   int         NOT NULL DEFAULT 60,
    health       text        NOT NULL DEFAULT 'unknown',   -- ok | degraded | unknown (offline is derived from last_seen)
    domain       text,                                     -- where the problem is: wifi, local, dns, device
    diagnosis    text
);
CREATE INDEX endpoints_org ON endpoints (org_id, hostname);

CREATE TABLE endpoint_samples (
    endpoint_id  uuid        NOT NULL REFERENCES endpoints (id) ON DELETE CASCADE,
    org_id       uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    ts           timestamptz NOT NULL,
    net_type     text,
    ssid         text,
    rssi         int,
    signal_pct   int,
    link_mbps    real,
    gateway_ms   real,
    gateway_loss real,
    dns_ms       real,
    dns_error    text,
    vpn          boolean,
    cpu          real,
    mem          real,
    battery      int,
    domain       text,
    diagnosis    text,
    PRIMARY KEY (endpoint_id, ts)
);
CREATE INDEX endpoint_samples_org_ts ON endpoint_samples (org_id, ts DESC);

CREATE TABLE endpoint_tests (
    id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id           uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    name             text        NOT NULL,
    type             text        NOT NULL CHECK (type IN ('http', 'tcp', 'dns', 'ping', 'ssl')),
    target           text        NOT NULL,
    config           jsonb       NOT NULL DEFAULT '{}',
    interval_seconds int         NOT NULL DEFAULT 300 CHECK (interval_seconds BETWEEN 30 AND 86400),
    timeout_seconds  int         NOT NULL DEFAULT 20 CHECK (timeout_seconds BETWEEN 5 AND 60),
    enabled          boolean     NOT NULL DEFAULT true,
    alert_pct        int         NOT NULL DEFAULT 30 CHECK (alert_pct BETWEEN 1 AND 100),   -- alert when this share of devices fails
    channel_id       uuid        REFERENCES alert_channels (id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX endpoint_tests_name ON endpoint_tests (org_id, lower(name));

CREATE TABLE endpoint_results (
    endpoint_id uuid        NOT NULL REFERENCES endpoints (id) ON DELETE CASCADE,
    test_id     uuid        NOT NULL REFERENCES endpoint_tests (id) ON DELETE CASCADE,
    org_id      uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    ts          timestamptz NOT NULL,
    status      text        NOT NULL,
    duration_ms int,
    error       text,
    steps       jsonb,
    net_type    text,
    asn         int,
    isp         text,
    domain      text,
    diagnosis   text,
    PRIMARY KEY (endpoint_id, test_id, ts)
);
CREATE INDEX endpoint_results_test_ts ON endpoint_results (test_id, ts DESC);
CREATE INDEX endpoint_results_org_ts ON endpoint_results (org_id, ts DESC);

CREATE TABLE endpoint_alert_state (
    test_id uuid        PRIMARY KEY REFERENCES endpoint_tests (id) ON DELETE CASCADE,
    state   text        NOT NULL CHECK (state IN ('ok', 'firing')),
    since   timestamptz NOT NULL DEFAULT now()
);

DO $mig$
DECLARE t text;
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    FOREACH t IN ARRAY ARRAY['endpoint_enroll_tokens', 'endpoints', 'endpoint_samples', 'endpoint_tests', 'endpoint_results'] LOOP
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO vantageprobe_app', t);
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
      EXECUTE format('CREATE POLICY team_isolation ON %I TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org())', t);
    END LOOP;
    GRANT SELECT, INSERT, UPDATE, DELETE ON endpoint_alert_state TO vantageprobe_app;
    ALTER TABLE endpoint_alert_state ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON endpoint_alert_state TO vantageprobe_app USING (EXISTS (SELECT 1 FROM endpoint_tests p WHERE p.id = endpoint_alert_state.test_id)) WITH CHECK (EXISTS (SELECT 1 FROM endpoint_tests p WHERE p.id = endpoint_alert_state.test_id));
  END IF;
END
$mig$;
