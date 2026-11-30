-- A year of access bought up front through a marketplace code. The cloud
-- reads these two columns wherever it asks "is this account paying", and each
-- annual code carries its own end date.
ALTER TABLE users ADD COLUMN deal_source TEXT;
ALTER TABLE users ADD COLUMN deal_expires_at INTEGER;
ALTER TABLE redemption_codes ADD COLUMN expires_at INTEGER;
