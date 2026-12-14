-- Free-form labels for finding, filtering and acting on checks in bulk.
ALTER TABLE checks ADD COLUMN tags text[] NOT NULL DEFAULT '{}';
CREATE INDEX checks_tags_idx ON checks USING gin (tags);
