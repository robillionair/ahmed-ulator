-- Muse sale recording: Ahmed can tell his Muse "50 litres Super cash" and
-- it records the sale via POST /api/sales with the EVENTS_TOKEN bearer.
-- client_request_id makes retries idempotent: the same id never creates
-- a second sale.

ALTER TABLE sales ADD COLUMN client_request_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_client_request_id
  ON sales(client_request_id) WHERE client_request_id IS NOT NULL;
