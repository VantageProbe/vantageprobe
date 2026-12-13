-- Questions across every site of a team (the Explore page, the query API) read real users' views by team and time.
CREATE INDEX IF NOT EXISTS rum_views_org_ts ON rum_views (org_id, ts DESC);
