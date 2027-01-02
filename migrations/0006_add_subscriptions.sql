-- Paid subscriptions through Square, and one place that decides how much storage each person gets.
--
-- Only adds things, apart from making trg_reservations_check again so that it reads the new view.
-- Nobody's allowance changes: users.storage_limit_bytes is still everyone's free allowance (2 GB, or
-- whatever an administrator chose), and paid storage is worked out on top of it.
--
-- No card numbers are ever stored. Square keeps the card, and this database only has Square's ID for it.
-- Times are UTC text. Columns ending in _date are calendar days from Square, like 2027-01-31.

-- ---------------------------------------------------------------- What can be bought

-- One row for each amount of storage and billing frequency on sale. There can be any number of rows.
-- It starts empty, because the prices aren't decided. See square-setup.md.
CREATE TABLE subscription_plans (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 64),
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
  storage_bytes INTEGER NOT NULL CHECK (typeof(storage_bytes) = 'integer' AND storage_bytes > 0),
  billing_frequency TEXT NOT NULL CHECK (billing_frequency IN ('monthly', 'annual')),
  -- In the currency's smallest unit, such as cents. Sent to Square with each new subscription, so many
  -- rows can share one Square plan variation. Empty means not decided, and then it can't be bought.
  price_amount INTEGER CHECK (price_amount IS NULL OR (typeof(price_amount) = 'integer' AND price_amount > 0)),
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (length(currency) = 3),
  square_plan_variation_id TEXT,
  is_available INTEGER NOT NULL DEFAULT 0 CHECK (is_available IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (is_available = 0 OR (price_amount IS NOT NULL AND square_plan_variation_id IS NOT NULL))
);
CREATE UNIQUE INDEX idx_subscription_plans_available
  ON subscription_plans (environment, storage_bytes, billing_frequency) WHERE is_available = 1;

-- ---------------------------------------------------------------- Who bought what

-- Sandbox and production have separate customers, so the environment is part of the key.
CREATE TABLE billing_customers (
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
  square_customer_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (user_id, environment),
  UNIQUE (environment, square_customer_id)
);

-- One row for each time someone subscribes. What they bought is copied here, so changing a plan later
-- never changes what an existing subscriber pays or gets.
CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY NOT NULL,       -- also the idempotency key sent to Square
  -- RESTRICT: cancel in Square before deleting an account, or Square would keep charging.
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
  plan_id TEXT NOT NULL,
  storage_bytes INTEGER NOT NULL CHECK (typeof(storage_bytes) = 'integer' AND storage_bytes > 0),
  billing_frequency TEXT NOT NULL CHECK (billing_frequency IN ('monthly', 'annual')),
  price_amount INTEGER NOT NULL CHECK (typeof(price_amount) = 'integer' AND price_amount > 0),
  currency TEXT NOT NULL,
  square_plan_variation_id TEXT NOT NULL,
  square_customer_id TEXT,
  square_card_id TEXT,
  square_subscription_id TEXT UNIQUE,
  -- INCOMPLETE and FAILED are this site's: Square hasn't confirmed it yet, or refused it. The rest are Square's.
  status TEXT NOT NULL DEFAULT 'INCOMPLETE' CHECK (status IN
    ('INCOMPLETE', 'FAILED', 'PENDING', 'ACTIVE', 'PAUSED', 'CANCELED', 'DEACTIVATED', 'COMPLETED')),
  submitted_at TEXT,                  -- when Square was first asked to start it
  start_date TEXT,
  canceled_date TEXT,                 -- when it stops, or stopped. Can be in the future
  charged_through_date TEXT,          -- the last day INVOICED, whether or not it was paid
  paid_through_date TEXT,             -- the last day really paid for
  next_billing_date TEXT,
  access_ends_at TEXT,                -- paid storage lasts until this moment, including any grace period
  last_paid_invoice_id TEXT,
  last_payment_at TEXT,
  unpaid_invoice_url TEXT,            -- Square's page for paying a bill that failed
  last_payment_failed_at TEXT,
  last_payment_failure_code TEXT,
  square_version INTEGER,
  synced_at TEXT,                     -- when the newest information used here was asked for
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_subscriptions_access ON subscriptions (user_id, access_ends_at);
CREATE INDEX idx_subscriptions_customer ON subscriptions (square_customer_id);
CREATE INDEX idx_subscriptions_synced ON subscriptions (synced_at);
-- Nobody can have two running at once, even by pressing the button in two tabs.
CREATE UNIQUE INDEX idx_subscriptions_one_open ON subscriptions (user_id, environment)
  WHERE status IN ('INCOMPLETE', 'PENDING', 'ACTIVE', 'PAUSED');

-- Notices received from Square, so a repeated one is recognized. The contents aren't kept.
CREATE TABLE billing_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  type TEXT NOT NULL,
  object_id TEXT,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  processed_at TEXT
);
CREATE INDEX idx_billing_events_received ON billing_events (received_at);

-- ---------------------------------------------------------------- How much storage each person gets

-- The only definition of someone's allowance: the larger of their free and paid storage. It compares
-- with the current time, so paid storage ends at the right moment even if no job or notice arrives.
CREATE VIEW storage_entitlements AS
SELECT user_id, free_bytes, paid_bytes, max(free_bytes, paid_bytes) AS limit_bytes
FROM (
  SELECT u.id AS user_id, u.storage_limit_bytes AS free_bytes,
    COALESCE((SELECT max(s.storage_bytes) FROM subscriptions s WHERE s.user_id = u.id
      AND s.access_ends_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), 0) AS paid_bytes
  FROM users u
);

-- The same as in 0003_add_file_storage.sql, except that user_full uses the view.
DROP TRIGGER trg_reservations_check;
CREATE TRIGGER trg_reservations_check BEFORE INSERT ON upload_reservations
BEGIN
  SELECT CASE
    WHEN NEW.status <> 'pending' THEN RAISE(ABORT, 'reservation_must_start_pending')
    -- No recent comparison with the bucket (or none ever): the real total isn't known, so refuse.
    WHEN COALESCE((SELECT checked_at FROM storage_totals WHERE id = 1), '')
      < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-48 hours') THEN RAISE(ABORT, 'usage_unknown')
    WHEN (SELECT used_bytes + reserved_bytes + unaccounted_bytes >= limit_bytes
      OR used_bytes + reserved_bytes + unaccounted_bytes + NEW.reserved_bytes > limit_bytes
      FROM storage_totals WHERE id = 1) THEN RAISE(ABORT, 'service_full')
    WHEN NOT EXISTS (SELECT 1 FROM users JOIN storage_usage ON user_id = users.id
      WHERE users.id = NEW.user_id AND account_status = 'active') THEN RAISE(ABORT, 'account_inactive')
    WHEN (SELECT used_bytes + reserved_bytes + NEW.reserved_bytes > limit_bytes
      FROM storage_entitlements e JOIN storage_usage u ON u.user_id = e.user_id
      WHERE e.user_id = NEW.user_id) THEN RAISE(ABORT, 'user_full')
    WHEN (SELECT count(*) FROM upload_reservations
      WHERE user_id = NEW.user_id AND status = 'pending') >= 20 THEN RAISE(ABORT, 'too_many_uploads')
    -- Tiny files take almost no storage but still fill the database, which has its own free limit.
    WHEN (SELECT file_count FROM storage_usage WHERE user_id = NEW.user_id) >= 10000
      THEN RAISE(ABORT, 'too_many_files')
  END;
END;
