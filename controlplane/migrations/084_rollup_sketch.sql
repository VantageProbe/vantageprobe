-- A mergeable summary of the durations of the runs that passed in an hour (and in a day), so a day's 95th percentile, and that of any
-- range of days, can be computed instead of bounded. It is a count of runs per logarithmic bucket: bucket k holds durations from
-- 1.02^(k-1) to 1.02^k milliseconds, so a percentile read from it is within 1% of the true one. Stored as {"bucket": count}, only for the
-- buckets that have runs, so an hour of a minute-by-minute check is a few hundred bytes and a day a little over a kilobyte.
-- Counts add exactly when summaries are merged. NULL means "not summarised" (a row written before this column): such a row keeps
-- its upper-bound p95, and a day with any such hour does too. An empty {} means the hour had no run that passed.
ALTER TABLE run_rollups ADD COLUMN dur_sketch jsonb;
ALTER TABLE run_rollups_daily ADD COLUMN dur_sketch jsonb;
