-- Months of dedicated address paid up front. A workspace with no plan can
-- still connect a LinkedIn account while it holds some, and the worker takes
-- one each time it buys or renews that account's address.
ALTER TABLE users ADD COLUMN address_credits INTEGER NOT NULL DEFAULT 0;
