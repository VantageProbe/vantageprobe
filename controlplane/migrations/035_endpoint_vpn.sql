-- The VPN a device is on, measured separately from the connection underneath it: the tunnel interface, its gateway, latency and loss through it.
ALTER TABLE endpoint_samples ADD COLUMN vpn_iface text;
ALTER TABLE endpoint_samples ADD COLUMN vpn_gateway_ip text;
ALTER TABLE endpoint_samples ADD COLUMN vpn_gateway_ms double precision;
ALTER TABLE endpoint_samples ADD COLUMN vpn_gateway_loss double precision;
