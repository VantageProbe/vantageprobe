-- Planned maintenance: alerts are held back while a window is active, and runs are flagged.
CREATE TABLE maintenance_windows (
    id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    name       text        NOT NULL,
    check_id   uuid        REFERENCES checks (id) ON DELETE CASCADE,   -- NULL = every check
    agent_id   uuid        REFERENCES agents (id) ON DELETE CASCADE,   -- NULL = every agent
    starts_at  timestamptz NOT NULL,
    ends_at    timestamptz NOT NULL CHECK (ends_at > starts_at),
    weekly     boolean     NOT NULL DEFAULT false,                     -- repeats every 7 days at the same time
    created_by text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX maintenance_windows_range ON maintenance_windows (starts_at, ends_at);
ALTER TABLE runs ADD COLUMN maintenance boolean NOT NULL DEFAULT false;
