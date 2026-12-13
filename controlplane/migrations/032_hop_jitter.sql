-- Jitter per hop: the average change between consecutive replies, and the largest.
ALTER TABLE hops ADD COLUMN jitter_ms real;
ALTER TABLE hops ADD COLUMN jitter_max_ms real;
