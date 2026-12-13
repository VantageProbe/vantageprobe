-- What the endpoint agent says it costs the device to run: its own memory and CPU, from its latest check-in.
ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS agent_usage jsonb;
