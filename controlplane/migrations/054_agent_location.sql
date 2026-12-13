-- Where each agent is: the cloud provider and region it reported, and a place on the map (from that region, from coordinates the agent declared, or chosen by hand).
ALTER TABLE agents ADD COLUMN provider        text;
ALTER TABLE agents ADD COLUMN region          text;
ALTER TABLE agents ADD COLUMN lat             real;
ALTER TABLE agents ADD COLUMN lon             real;
ALTER TABLE agents ADD COLUMN location_label  text;
ALTER TABLE agents ADD COLUMN location_source text CHECK (location_source IN ('detected', 'declared', 'manual'));
