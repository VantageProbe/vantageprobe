-- An agent created without a name takes its server's name the first time it reports in, then keeps it (until someone renames it).
ALTER TABLE agents ADD COLUMN name_auto boolean NOT NULL DEFAULT false;
