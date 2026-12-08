-- Existing nodes retain NULL/NULL and use the original provisioning recovery window.
-- New attempts record their own start and settlement, so an old node cannot be retired
-- while a late create is still in flight. A crashed unsettled attempt fails closed;
-- the existing owner/operator removal attestation is its explicit recovery path.
ALTER TABLE nodes ADD COLUMN provider_create_started_at TEXT;
ALTER TABLE nodes ADD COLUMN provider_create_settled_at TEXT;
