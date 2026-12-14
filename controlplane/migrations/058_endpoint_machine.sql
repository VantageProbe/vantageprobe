-- What a device is connected through, and what the machine is. Both are the latest report, not a history: the charts keep the history.
ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS adapters jsonb;   -- every network adapter that is up, and which one the traffic uses
ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS hardware jsonb;   -- model, processor, memory, disk, operating system build, domain
