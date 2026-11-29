-- Migration 0002: one-time purchase + refund requests
-- Adds the tables used by the one-time (non-subscription) Pro flow.

CREATE TABLE IF NOT EXISTS purchases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    order_id TEXT NOT NULL UNIQUE,
    capture_id TEXT,
    amount REAL NOT NULL,
    currency TEXT NOT NULL DEFAULT 'USD',
    status TEXT NOT NULL DEFAULT 'completed',   -- completed | refunded
    captured_at TEXT DEFAULT (datetime('now')),
    created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_purchases_email ON purchases(email);
CREATE INDEX IF NOT EXISTS idx_purchases_order ON purchases(order_id);

CREATE TABLE IF NOT EXISTS refund_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    order_id TEXT NOT NULL,
    reason TEXT NOT NULL,                        -- not_better | used_once | free_enough | not_working | changed_mind
    note TEXT,
    status TEXT NOT NULL DEFAULT 'requested',    -- requested | refunded | rejected | failed
    refund_id TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    decided_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_refund_order ON refund_requests(order_id);
CREATE INDEX IF NOT EXISTS idx_refund_status ON refund_requests(status);
