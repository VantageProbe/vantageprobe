-- What each agent last said about itself: its clock against the control plane's, results waiting on its disk, the tools it has, how long it has run.
ALTER TABLE agents ADD COLUMN health    jsonb;
ALTER TABLE agents ADD COLUMN health_at timestamptz;
