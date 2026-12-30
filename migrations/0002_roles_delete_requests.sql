-- Owner/cashier roles: cashier undo/delete becomes a request the owner
-- approves. Approved (or owner-initiated) deletes void the sale instead of
-- hard-deleting it, so history and audit survive. Voided sales are excluded
-- from every total; sales with a pending request still count until approved.

ALTER TABLE sales ADD COLUMN delete_requested_at TEXT;
ALTER TABLE sales ADD COLUMN delete_requested_by TEXT; -- role: cashier
ALTER TABLE sales ADD COLUMN voided_at TEXT;
ALTER TABLE sales ADD COLUMN voided_by TEXT; -- role: owner

CREATE TABLE IF NOT EXISTS sale_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id INTEGER NOT NULL,
  action TEXT NOT NULL, -- delete_requested | delete_approved | delete_rejected | deleted_by_owner
  actor_role TEXT NOT NULL, -- owner | cashier
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sale_audit_sale ON sale_audit(sale_id);
CREATE INDEX IF NOT EXISTS idx_sales_delete_requested ON sales(delete_requested_at);

-- Add the Super fuel option if the station does not already have one.
-- Price is a starting point only; the owner edits it in Settings.
INSERT INTO fuels (name, price_per_litre, sort_order, active)
SELECT 'Super', 1250, COALESCE((SELECT MAX(sort_order) FROM fuels), -1) + 1, 1
WHERE NOT EXISTS (
  SELECT 1 FROM fuels WHERE active = 1 AND lower(name) = 'super'
);
