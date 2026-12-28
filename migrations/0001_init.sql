-- The Ahmed-ulator schema (Cloudflare D1 / SQLite)

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS fuels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  price_per_litre INTEGER NOT NULL, -- IQD, whole dinars
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS shifts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  status TEXT NOT NULL DEFAULT 'open', -- open | closed
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  counted_cash INTEGER,
  denominations TEXT, -- JSON { "50000": 3, ... }
  expenses INTEGER NOT NULL DEFAULT 0,
  expected_cash INTEGER,
  difference INTEGER,
  reason TEXT,
  meters TEXT -- JSON [{ fuel_id, fuel_name, opening, closing }]
);

CREATE TABLE IF NOT EXISTS sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shift_id INTEGER NOT NULL REFERENCES shifts(id),
  fuel_id INTEGER REFERENCES fuels(id),
  fuel_name TEXT NOT NULL, -- snapshot, so renames don't rewrite history
  price_per_litre INTEGER NOT NULL,
  litres REAL NOT NULL,
  amount_iqd INTEGER NOT NULL,
  payment TEXT NOT NULL, -- cash | card | credit
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sales_shift ON sales(shift_id);
CREATE INDEX IF NOT EXISTS idx_sales_created ON sales(created_at);
CREATE INDEX IF NOT EXISTS idx_shifts_status ON shifts(status);
