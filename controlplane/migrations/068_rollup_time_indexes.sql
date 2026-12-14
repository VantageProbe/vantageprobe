-- The hourly pass that builds daily rows and the retention deletes both select by time alone, across every check; the
-- primary keys lead with the check, so without these they read the whole table. At a few thousand checks that is tens of
-- millions of rows (one per check, agent and hour for the retention period).
CREATE INDEX run_rollups_hour ON run_rollups (hour);
CREATE INDEX run_rollups_daily_day ON run_rollups_daily (day);
