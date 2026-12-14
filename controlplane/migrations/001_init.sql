-- Control plane schema. Language-independent; applied at control plane start-up.

CREATE TABLE agents (
    id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    name        text        NOT NULL UNIQUE,
    site        text        NOT NULL DEFAULT '',
    token_hash  text        NOT NULL UNIQUE,        -- sha256(token), hex. The token is shown once.
    enabled     boolean     NOT NULL DEFAULT true,
    version     text,
    hostname    text,
    browser     boolean     NOT NULL DEFAULT false, -- can this agent run Playwright checks?
    last_seen   timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE checks (
    id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    slug             text        NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]*$'),
    name             text        NOT NULL,
    type             text        NOT NULL CHECK (type IN ('http', 'tcp', 'dns', 'browser', 'traceroute')),
    target           text        NOT NULL,
    config           jsonb       NOT NULL DEFAULT '{}',
    interval_seconds int         NOT NULL CHECK (interval_seconds >= 10),
    timeout_seconds  int         NOT NULL DEFAULT 60 CHECK (timeout_seconds BETWEEN 1 AND 600),
    enabled          boolean     NOT NULL DEFAULT true,
    all_agents       boolean     NOT NULL DEFAULT true,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE check_agents (
    check_id uuid NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
    agent_id uuid NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
    PRIMARY KEY (check_id, agent_id)
);

-- One row per scheduled execution of a check on an agent.
CREATE TABLE jobs (
    id            bigserial   PRIMARY KEY,
    check_id      uuid        NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
    agent_id      uuid        NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
    scheduled_for timestamptz NOT NULL DEFAULT now(),
    status        text        NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'leased', 'done', 'expired')),
    leased_at     timestamptz,
    lease_expires timestamptz,
    finished_at   timestamptz
);
-- At most one open job per (check, agent): makes the scheduler race-safe.
CREATE UNIQUE INDEX jobs_one_open ON jobs (check_id, agent_id) WHERE status IN ('pending', 'leased');
CREATE INDEX jobs_pair_time ON jobs (check_id, agent_id, scheduled_for DESC);
CREATE INDEX jobs_pending   ON jobs (agent_id, scheduled_for) WHERE status = 'pending';

-- Results. Column names are stable so that dashboards and queries can rely on them.
CREATE TABLE runs (
    uid             text        PRIMARY KEY,         -- 'job-<jobs.id>'
    run_id          text        NOT NULL,
    retry           int         NOT NULL DEFAULT 0,
    ts              timestamptz NOT NULL,
    check_id        uuid        REFERENCES checks (id) ON DELETE SET NULL,
    agent_uuid      uuid        REFERENCES agents (id) ON DELETE SET NULL,
    job_id          bigint,
    agent_id        text,                            -- agent name
    agent_site      text,
    test_id         text        NOT NULL,            -- check slug
    test_name       text,
    suite           text,
    target          text,
    project         text,
    status          text        NOT NULL,            -- passed | failed
    raw_status      text,                            -- passed | failed | timedOut
    error           text,
    duration_ms     int,
    report_path     text,                            -- relative to /artifacts
    results_path    text,
    request_count   int,
    failed_requests int,
    http_errors     int,
    console_errors  int,
    page_errors     int,
    extra           jsonb                            -- network/console detail, check data
);
CREATE INDEX runs_ts_idx      ON runs (ts DESC);
CREATE INDEX runs_test_ts_idx ON runs (test_id, ts DESC);
CREATE INDEX runs_site_ts_idx ON runs (agent_site, ts DESC);
CREATE INDEX runs_check_ts_idx ON runs (check_id, ts DESC);

CREATE TABLE run_steps (
    run_uid text NOT NULL REFERENCES runs (uid) ON DELETE CASCADE,
    step    text NOT NULL,
    ms      int  NOT NULL,
    PRIMARY KEY (run_uid, step)
);

CREATE TABLE page_perf (
    run_uid        text NOT NULL REFERENCES runs (uid) ON DELETE CASCADE,
    page           text NOT NULL,
    ttfb_ms        int,
    dom_content_ms int,
    load_ms        int,
    fcp_ms         int,
    lcp_ms         int,
    PRIMARY KEY (run_uid, page)
);
