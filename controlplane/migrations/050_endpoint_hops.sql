-- The route from a device to each app it tests: the hops (with owner and verdict) of the latest trace, kept with the result.
ALTER TABLE endpoint_results ADD COLUMN hops jsonb;
