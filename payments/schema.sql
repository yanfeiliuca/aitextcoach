-- aitextcoach · D1 schema（一次性付费 + 退款申请）
CREATE TABLE IF NOT EXISTS purchases (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  email      TEXT NOT NULL,
  order_id   TEXT NOT NULL UNIQUE,
  capture_id TEXT,
  amount     REAL NOT NULL,
  currency   TEXT NOT NULL DEFAULT 'USD',
  status     TEXT NOT NULL DEFAULT 'completed',  -- completed | refunded
  captured_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_purchases_email ON purchases(email);

CREATE TABLE IF NOT EXISTS usage (
  email TEXT NOT NULL,
  day   TEXT NOT NULL,
  cnt   INTEGER NOT NULL DEFAULT 0,
  chars INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (email, day)
);

-- 退款申请：客户在 /refund 页面提交，reason 只能是 5 个 code 之一
CREATE TABLE IF NOT EXISTS refund_requests (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  email      TEXT NOT NULL,
  order_id   TEXT NOT NULL,
  reason     TEXT NOT NULL,   -- not_better | used_once | free_enough | not_working | changed_mind
  note       TEXT,
  status     TEXT NOT NULL DEFAULT 'requested', -- requested | refunded | rejected | failed
  refund_id  TEXT,            -- PayPal refund id
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_refund_order ON refund_requests(order_id);

CREATE TABLE IF NOT EXISTS click_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event TEXT NOT NULL,
  page TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
