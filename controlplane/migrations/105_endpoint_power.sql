-- What a device said about its power with its last check-in: on mains ('ac'), on battery ('battery') or on a low battery ('low'),
-- and how often it reports while it saves its battery. A device that stretches its interval is not offline until three of
-- those stretched intervals have passed.
ALTER TABLE endpoints
  ADD COLUMN power text CHECK (power IN ('ac', 'battery', 'low')),
  ADD COLUMN power_interval_s int;
