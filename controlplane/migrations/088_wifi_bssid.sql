-- The access point a device was attached to at each sample, so a move from one to another (a roam) can be told from a drop.
ALTER TABLE endpoint_samples ADD COLUMN wifi_bssid text;
