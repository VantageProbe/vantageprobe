-- A run started by a person ("Run now") is a test, not a measurement: it shows up for whoever asked and in the run list,
-- but never counts toward alerts, availability, baselines or incidents.
ALTER TABLE jobs ADD COLUMN manual boolean NOT NULL DEFAULT false;
ALTER TABLE jobs ADD COLUMN requested_by text;
ALTER TABLE runs ADD COLUMN manual boolean NOT NULL DEFAULT false;
