-- A check can target a site instead of listing agents: one online agent at the site runs it (rotating, with
-- failover), or every agent at the site when every_agent is true.
CREATE TABLE check_sites (
    check_id    uuid    NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
    site        text    NOT NULL,
    every_agent boolean NOT NULL DEFAULT false,
    PRIMARY KEY (check_id, site)
);
