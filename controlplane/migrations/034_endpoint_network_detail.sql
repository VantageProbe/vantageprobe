-- What an endpoint sample says about the way out: which interface and gateway, the Wi-Fi channel and band, how the gateway was probed.
ALTER TABLE endpoint_samples ADD COLUMN iface text;
ALTER TABLE endpoint_samples ADD COLUMN gateway_ip text;
ALTER TABLE endpoint_samples ADD COLUMN gateway_probe text;
ALTER TABLE endpoint_samples ADD COLUMN wifi_channel int;
ALTER TABLE endpoint_samples ADD COLUMN wifi_band text;
