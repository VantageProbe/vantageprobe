-- Network path, waterfall and alerting.

ALTER TABLE runs
    ADD COLUMN path_sig       text,      -- hash of the AS-level path (traceroute checks)
    ADD COLUMN dest_loss_pct  real,      -- loss at the destination hop
    ADD COLUMN problem_hop    int;       -- first hop with loss that persists to the destination

CREATE TABLE hops (
    run_uid   text NOT NULL REFERENCES runs (uid) ON DELETE CASCADE,
    hop       int  NOT NULL,
    ip        text,                      -- NULL = no reply
    loss_pct  real,
    sent      int,
    last_ms   real,
    avg_ms    real,
    best_ms   real,
    worst_ms  real,
    stdev_ms  real,
    asn       int,
    org       text,
    rdns      text,
    verdict   text,                      -- ok | ignored (ICMP rate limiting) | problem
    PRIMARY KEY (run_uid, hop)
);

CREATE TABLE ip_info (
    ip         text PRIMARY KEY,
    asn        int,
    org        text,
    rdns       text,
    fetched_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE run_requests (
    run_uid       text NOT NULL REFERENCES runs (uid) ON DELETE CASCADE,
    seq           int  NOT NULL,
    step          text,
    url           text,
    domain        text,
    provider      text,
    method        text,
    status        int,
    resource_type text,
    start_ms      int,                   -- relative to the first request of the run
    dns_ms        int,
    connect_ms    int,
    ssl_ms        int,
    wait_ms       int,
    receive_ms    int,
    total_ms      int,
    bytes         int,
    PRIMARY KEY (run_uid, seq)
);

CREATE TABLE alert_channels (
    id      uuid    PRIMARY KEY DEFAULT gen_random_uuid(),
    name    text    NOT NULL UNIQUE,
    kind    text    NOT NULL CHECK (kind IN ('webhook', 'slack')),
    url     text    NOT NULL,
    enabled boolean NOT NULL DEFAULT true
);

CREATE TABLE alert_rules (
    id          uuid    PRIMARY KEY DEFAULT gen_random_uuid(),
    name        text    NOT NULL,
    check_id    uuid    REFERENCES checks (id) ON DELETE CASCADE,   -- NULL = every check
    kind        text    NOT NULL CHECK (kind IN ('consecutive_failures', 'duration_over_ms', 'dest_loss_over_pct')),
    threshold   numeric NOT NULL DEFAULT 0,
    consecutive int     NOT NULL DEFAULT 1 CHECK (consecutive BETWEEN 1 AND 100),
    channel_id  uuid    REFERENCES alert_channels (id) ON DELETE SET NULL,
    enabled     boolean NOT NULL DEFAULT true
);

CREATE TABLE alert_state (
    rule_id  uuid NOT NULL REFERENCES alert_rules (id) ON DELETE CASCADE,
    check_id uuid NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
    agent_id uuid NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
    state    text NOT NULL CHECK (state IN ('ok', 'firing')),
    since    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (rule_id, check_id, agent_id)
);

CREATE TABLE alert_events (
    id             bigserial   PRIMARY KEY,
    ts             timestamptz NOT NULL DEFAULT now(),
    rule_name      text,
    check_slug     text,
    agent_name     text,
    state          text,
    message        text,
    delivered      boolean,
    delivery_error text
);
CREATE INDEX alert_events_ts ON alert_events (ts DESC);
