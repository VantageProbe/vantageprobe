-- A team secret can live in another system (a vault, a cloud secret store, a file on the agent):
-- VantageProbe keeps only which system and which reference, and the agent fetches the value when a run
-- needs it. A secret has either a stored value or a provider and reference, never both.
ALTER TABLE secrets
    ALTER COLUMN ciphertext DROP NOT NULL,
    ADD COLUMN provider  text,
    ADD COLUMN reference jsonb,
    ADD CONSTRAINT secrets_value_or_reference CHECK (
        (provider IS NULL AND reference IS NULL AND ciphertext IS NOT NULL)
        OR (provider IS NOT NULL AND reference IS NOT NULL AND ciphertext IS NULL));
