-- When a person last had the live page open for this run. The agent asks, and streams a scheduled run's steps and pictures only
-- while it is recent, so a run nobody is watching costs nothing extra.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS watched_at timestamptz;
