-- What an agent says about the machine it runs on (hardware, operating system, addresses), kept as reported so the Agents page can show it.
ALTER TABLE agents ADD COLUMN sysinfo jsonb;
ALTER TABLE agents ADD COLUMN sysinfo_at timestamptz;
