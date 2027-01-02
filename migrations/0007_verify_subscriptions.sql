-- Makes paid storage depend on several records that have to agree, instead of on one column.
--
-- Adds a payment ledger, a history of every change in someone's allowance, a list of disagreements with
-- Square, and a time limit on how long an answer from Square can be relied on. Nothing is deleted, and nobody's
-- free allowance changes. Undo it with rollback/0006-0007.sql (see subscription-recovery.md).
--
-- The website can't skip the triggers here. They also stop most mistakes made by hand.

-- ---------------------------------------------------------------- Which Square account counts

-- One row, written by the Worker from SQUARE_ENVIRONMENT. Until it's there, nobody has paid storage.
-- After switching to production, Sandbox subscriptions stop counting at once.
CREATE TABLE billing_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
  scanned_at TEXT,                    -- the last full look through Square's own lists
  payments_scanned_to TEXT            -- payments changed up to this time are in the ledger
);

-- ---------------------------------------------------------------- Subscriptions

ALTER TABLE subscriptions ADD COLUMN verification TEXT NOT NULL DEFAULT 'pending' CHECK (verification IN
  ('pending', 'active', 'payment_pending', 'payment_failed', 'cancellation_pending', 'expired', 'refunded', 'disputed', 'inconsistent'));
ALTER TABLE subscriptions ADD COLUMN verified_until TEXT;       -- Square's answer can't be relied on after this
ALTER TABLE subscriptions ADD COLUMN last_attempt_at TEXT;      -- when Square was last asked, even if it didn't answer
ALTER TABLE subscriptions ADD COLUMN last_error TEXT;
ALTER TABLE subscriptions ADD COLUMN cancel_requested_at TEXT;
ALTER TABLE subscriptions ADD COLUMN ended_at TEXT;             -- when Square was first seen to have stopped it

-- Someone who has canceled can buy a bigger plan before the old one runs out, so two rows can be open. The
-- Worker only starts one when no other is going to renew. This stops two checkouts at the same time.
DROP INDEX idx_subscriptions_one_open;
CREATE UNIQUE INDEX idx_subscriptions_one_checkout ON subscriptions (user_id, environment) WHERE status = 'INCOMPLETE';
CREATE INDEX idx_subscriptions_user ON subscriptions (user_id, created_at);

-- What was bought can't change afterwards. An upgrade is a new row.
CREATE TRIGGER trg_subscriptions_fixed BEFORE UPDATE ON subscriptions
WHEN NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.environment IS NOT OLD.environment OR NEW.plan_id IS NOT OLD.plan_id
  OR NEW.storage_bytes IS NOT OLD.storage_bytes OR NEW.billing_frequency IS NOT OLD.billing_frequency
  OR NEW.price_amount IS NOT OLD.price_amount OR NEW.currency IS NOT OLD.currency
  OR NEW.square_plan_variation_id IS NOT OLD.square_plan_variation_id OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.square_customer_id IS NOT NULL AND NEW.square_customer_id IS NOT OLD.square_customer_id)
  OR (OLD.square_subscription_id IS NOT NULL AND NEW.square_subscription_id IS NOT OLD.square_subscription_id)
BEGIN SELECT RAISE(ABORT, 'subscription_cannot_change'); END;

CREATE TRIGGER trg_subscriptions_keep BEFORE DELETE ON subscriptions
BEGIN SELECT RAISE(ABORT, 'subscription_cannot_be_deleted'); END;

-- It has to be a real plan, copied exactly.
CREATE TRIGGER trg_subscriptions_match_plan BEFORE INSERT ON subscriptions
WHEN NOT EXISTS (SELECT 1 FROM subscription_plans p WHERE p.id = NEW.plan_id AND p.environment = NEW.environment
  AND p.storage_bytes = NEW.storage_bytes AND p.billing_frequency = NEW.billing_frequency AND p.price_amount = NEW.price_amount
  AND p.currency = NEW.currency AND p.square_plan_variation_id = NEW.square_plan_variation_id)
BEGIN SELECT RAISE(ABORT, 'subscription_does_not_match_plan'); END;

-- Plans are also proof of what people bought. To change a price, turn the plan off and add another. Empty
-- prices can still be filled in, and plans can be turned on and off.
CREATE TRIGGER trg_plans_fixed BEFORE UPDATE ON subscription_plans
WHEN NEW.id IS NOT OLD.id OR NEW.environment IS NOT OLD.environment OR NEW.storage_bytes IS NOT OLD.storage_bytes
  OR NEW.billing_frequency IS NOT OLD.billing_frequency
  OR (OLD.price_amount IS NOT NULL AND (NEW.price_amount IS NOT OLD.price_amount OR NEW.currency IS NOT OLD.currency))
  OR (OLD.square_plan_variation_id IS NOT NULL AND NEW.square_plan_variation_id IS NOT OLD.square_plan_variation_id)
BEGIN SELECT RAISE(ABORT, 'plan_cannot_change'); END;

CREATE TRIGGER trg_plans_keep BEFORE DELETE ON subscription_plans
WHEN EXISTS (SELECT 1 FROM subscriptions WHERE plan_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'plan_in_use'); END;

-- A person can't be moved to another person's Square customer.
CREATE TRIGGER trg_billing_customers_fixed BEFORE UPDATE ON billing_customers
BEGIN SELECT RAISE(ABORT, 'customer_cannot_change'); END;

-- Every state a subscription has been in. Written by the trigger only.
CREATE TABLE subscription_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id TEXT NOT NULL REFERENCES subscriptions (id) ON DELETE RESTRICT,
  status TEXT NOT NULL,
  verification TEXT NOT NULL,
  canceled_date TEXT,
  charged_through_date TEXT,
  paid_through_date TEXT,
  access_ends_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_subscription_history ON subscription_history (subscription_id, id);
CREATE TRIGGER trg_subscriptions_history AFTER UPDATE ON subscriptions
WHEN NEW.status IS NOT OLD.status OR NEW.verification IS NOT OLD.verification OR NEW.canceled_date IS NOT OLD.canceled_date
  OR NEW.charged_through_date IS NOT OLD.charged_through_date OR NEW.paid_through_date IS NOT OLD.paid_through_date
  OR NEW.access_ends_at IS NOT OLD.access_ends_at
BEGIN
  INSERT INTO subscription_history (subscription_id, status, verification, canceled_date, charged_through_date, paid_through_date, access_ends_at)
  VALUES (NEW.id, NEW.status, NEW.verification, NEW.canceled_date, NEW.charged_through_date, NEW.paid_through_date, NEW.access_ends_at);
END;

-- ---------------------------------------------------------------- Payments

-- One row for each payment attempt, copied from Square's Payments API and never from a notice or a browser.
CREATE TABLE billing_payments (
  square_payment_id TEXT PRIMARY KEY NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  -- Empty until it's known what the payment was for. Then it can't pay for anything else.
  subscription_id TEXT REFERENCES subscriptions (id) ON DELETE RESTRICT,
  square_invoice_id TEXT,
  square_order_id TEXT,
  square_customer_id TEXT,
  amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer' AND amount >= 0),
  currency TEXT NOT NULL,
  status TEXT NOT NULL,               -- Square's: APPROVED, PENDING, COMPLETED, CANCELED or FAILED
  refunded_amount INTEGER NOT NULL DEFAULT 0 CHECK (typeof(refunded_amount) = 'integer' AND refunded_amount >= 0),
  refund_status TEXT NOT NULL DEFAULT 'none' CHECK (refund_status IN ('none', 'partial', 'full')), -- only for reading. The amount decides
  failure_code TEXT,
  created_at TEXT NOT NULL,           -- at Square, like the next two
  completed_at TEXT,
  updated_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_billing_payments_subscription ON billing_payments (subscription_id, square_invoice_id);
CREATE INDEX idx_billing_payments_user ON billing_payments (user_id, created_at);
CREATE INDEX idx_billing_payments_order ON billing_payments (square_order_id);

CREATE TRIGGER trg_billing_payments_fixed BEFORE UPDATE ON billing_payments
WHEN NEW.square_payment_id IS NOT OLD.square_payment_id OR NEW.environment IS NOT OLD.environment OR NEW.user_id IS NOT OLD.user_id
  OR NEW.amount IS NOT OLD.amount OR NEW.currency IS NOT OLD.currency OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.subscription_id IS NOT NULL AND NEW.subscription_id IS NOT OLD.subscription_id)
  OR (OLD.square_invoice_id IS NOT NULL AND NEW.square_invoice_id IS NOT OLD.square_invoice_id)
BEGIN SELECT RAISE(ABORT, 'payment_cannot_change'); END;
CREATE TRIGGER trg_billing_payments_keep BEFORE DELETE ON billing_payments
BEGIN SELECT RAISE(ABORT, 'payment_cannot_be_deleted'); END;

-- Each change to a payment, such as a refund. Append-only.
CREATE TABLE billing_payment_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  square_payment_id TEXT NOT NULL REFERENCES billing_payments (square_payment_id) ON DELETE RESTRICT,
  status TEXT NOT NULL,
  refunded_amount INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_billing_payment_history ON billing_payment_history (square_payment_id, id);
CREATE TRIGGER trg_billing_payments_first AFTER INSERT ON billing_payments
BEGIN
  INSERT INTO billing_payment_history (square_payment_id, status, refunded_amount) VALUES (NEW.square_payment_id, NEW.status, NEW.refunded_amount);
END;
CREATE TRIGGER trg_billing_payments_changed AFTER UPDATE ON billing_payments
WHEN NEW.status IS NOT OLD.status OR NEW.refunded_amount IS NOT OLD.refunded_amount
BEGIN
  INSERT INTO billing_payment_history (square_payment_id, status, refunded_amount) VALUES (NEW.square_payment_id, NEW.status, NEW.refunded_amount);
END;

CREATE TABLE billing_disputes (
  square_dispute_id TEXT PRIMARY KEY NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
  square_payment_id TEXT NOT NULL,    -- not a foreign key, because the dispute can be heard of first
  state TEXT NOT NULL,
  reason TEXT,
  amount INTEGER,
  currency TEXT,
  updated_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_billing_disputes_payment ON billing_disputes (square_payment_id);

-- ---------------------------------------------------------------- Notices from Square

ALTER TABLE billing_events ADD COLUMN status TEXT NOT NULL DEFAULT 'received'
  CHECK (status IN ('received', 'processed', 'ignored', 'failed'));
ALTER TABLE billing_events ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE billing_events ADD COLUMN last_attempt_at TEXT;
ALTER TABLE billing_events ADD COLUMN last_error TEXT;
ALTER TABLE billing_events ADD COLUMN related_id TEXT;          -- an invoice's subscription, or a refund's payment
ALTER TABLE billing_events ADD COLUMN object_version INTEGER;
ALTER TABLE billing_events ADD COLUMN event_created_at TEXT;
UPDATE billing_events SET status = 'processed' WHERE processed_at IS NOT NULL;
CREATE INDEX idx_billing_events_waiting ON billing_events (received_at) WHERE status IN ('received', 'failed');

-- ---------------------------------------------------------------- Disagreements with Square

-- An open one needs a person to look at it. Ones that fixed themselves are kept as well, already resolved.
CREATE TABLE billing_discrepancies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject TEXT NOT NULL,              -- subscriptions.id, or Square's ID for something unknown here
  kind TEXT NOT NULL,
  user_id TEXT,
  details TEXT CHECK (details IS NULL OR json_valid(details)),
  opened_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  resolved_at TEXT
);
CREATE UNIQUE INDEX idx_billing_discrepancies_open ON billing_discrepancies (subject, kind) WHERE resolved_at IS NULL;
CREATE INDEX idx_billing_discrepancies_user ON billing_discrepancies (user_id);

-- ---------------------------------------------------------------- Free allowances above 2 GB

-- users.storage_limit_bytes alone can't give anyone more than the free 2 GB. Anything above it needs the
-- administrator's decision recorded here too, with the same number. The newest row for a person counts.
CREATE TABLE storage_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  limit_bytes INTEGER NOT NULL CHECK (typeof(limit_bytes) = 'integer' AND limit_bytes BETWEEN 0 AND 9500000000),
  granted_by TEXT,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_storage_grants_user ON storage_grants (user_id, id);
CREATE TRIGGER trg_storage_grants_fixed BEFORE UPDATE ON storage_grants
BEGIN SELECT RAISE(ABORT, 'grant_cannot_change'); END;
-- Allowances that administrators have already raised stay as they are.
INSERT INTO storage_grants (user_id, limit_bytes, reason)
  SELECT id, storage_limit_bytes, 'Already in place when grants were introduced' FROM users
  WHERE storage_limit_bytes > 2000000000 AND storage_limit_bytes <= 9500000000;

-- ---------------------------------------------------------------- How much storage each person gets

-- Whether each subscription gives storage right now, and why. Every condition is checked again each time this is
-- read, so time passing is enough to end it, even if every job and notice stops. One wrong value isn't enough to
-- start it: the status, the dates, the plan, the customer and a real payment all have to agree.
CREATE VIEW subscription_entitlements AS
SELECT subscription_id, user_id, storage_bytes, state, state IN ('active', 'payment_pending', 'cancellation_pending', 'payment_failed')
  AND access_ends_at > now AS grants
FROM (
  SELECT s.id AS subscription_id, s.user_id, s.storage_bytes, s.access_ends_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS now,
    CASE
      WHEN s.environment IS NOT (SELECT environment FROM billing_settings WHERE id = 1) THEN 'inconsistent'
      WHEN s.status NOT IN ('PENDING', 'ACTIVE', 'PAUSED', 'CANCELED', 'DEACTIVATED', 'COMPLETED')
        OR s.verification IN ('pending', 'refunded', 'disputed', 'inconsistent')
        THEN CASE WHEN s.status = 'FAILED' THEN 'expired' ELSE s.verification END
      WHEN COALESCE(s.access_ends_at, '') <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        THEN CASE WHEN s.verification = 'payment_failed' THEN 'payment_failed' ELSE 'expired' END
      WHEN COALESCE(s.verified_until, '') <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now') THEN 'unverified'
      -- No rule gives more than 31 days of verification or 32 days after the last paid day, so this was made up.
      WHEN s.verified_until > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+31 days')
        OR s.access_ends_at > COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', s.paid_through_date, '+32 days'), '') THEN 'inconsistent'
      WHEN s.square_subscription_id IS NULL
        OR NOT EXISTS (SELECT 1 FROM billing_customers c WHERE c.user_id = s.user_id AND c.environment = s.environment
          AND c.square_customer_id = s.square_customer_id)
        OR NOT EXISTS (SELECT 1 FROM subscription_plans p WHERE p.id = s.plan_id AND p.environment = s.environment
          AND p.storage_bytes = s.storage_bytes AND p.price_amount = s.price_amount AND p.currency = s.currency)
        -- The ledger has enough completed payments for the period, and no more than half was refunded.
        OR (SELECT sum(p.amount) >= s.price_amount AND sum(p.refunded_amount) * 2 <= sum(p.amount) FROM billing_payments p
          WHERE p.subscription_id = s.id AND p.user_id = s.user_id AND p.environment = s.environment
            AND p.square_invoice_id = s.last_paid_invoice_id AND p.currency = s.currency AND p.status = 'COMPLETED') IS NOT 1
        OR EXISTS (SELECT 1 FROM billing_disputes d JOIN billing_payments p ON p.square_payment_id = d.square_payment_id
          WHERE p.subscription_id = s.id AND p.square_invoice_id = s.last_paid_invoice_id
            AND d.state NOT IN ('WON', 'INQUIRY_CLOSED', 'INQUIRY_EVIDENCE_REQUIRED', 'INQUIRY_PROCESSING'))
        THEN 'inconsistent'
      ELSE s.verification
    END AS state
  FROM subscriptions s
);

-- The trigger reads the view, so it's taken away before the view is replaced, and put back the same.
DROP TRIGGER trg_reservations_check;
DROP VIEW storage_entitlements;
CREATE VIEW storage_entitlements AS
SELECT user_id, free_bytes, paid_bytes, max(free_bytes, paid_bytes) AS limit_bytes
FROM (
  SELECT u.id AS user_id,
    CASE WHEN u.storage_limit_bytes <= 2000000000 OR u.storage_limit_bytes =
      (SELECT limit_bytes FROM storage_grants g WHERE g.user_id = u.id ORDER BY g.id DESC LIMIT 1)
      THEN u.storage_limit_bytes ELSE 2000000000 END AS free_bytes,
    COALESCE((SELECT max(e.storage_bytes) FROM subscription_entitlements e WHERE e.user_id = u.id AND e.grants), 0) AS paid_bytes
  FROM users u
);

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

-- ---------------------------------------------------------------- Every change in someone's allowance

-- Append-only. user_id isn't a foreign key, so the record outlives the account.
CREATE TABLE entitlement_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  previous_bytes INTEGER NOT NULL,
  new_bytes INTEGER NOT NULL,
  reason TEXT NOT NULL,
  subscription_id TEXT,
  square_payment_id TEXT,
  verified_at TEXT,                   -- when Square gave the answer this is based on
  source TEXT NOT NULL,               -- webhook, checkout, upload, reconciliation, administrator...
  is_automated INTEGER NOT NULL CHECK (is_automated IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_entitlement_changes_user ON entitlement_changes (user_id, id);
INSERT INTO entitlement_changes (user_id, previous_bytes, new_bytes, reason, source, is_automated)
  SELECT user_id, 2000000000, limit_bytes, 'Allowance when this history began', 'migration', 1 FROM storage_entitlements WHERE limit_bytes <> 2000000000;
CREATE TRIGGER trg_entitlement_changes_fixed BEFORE UPDATE ON entitlement_changes
BEGIN SELECT RAISE(ABORT, 'history_cannot_change'); END;
CREATE TRIGGER trg_entitlement_changes_keep BEFORE DELETE ON entitlement_changes
BEGIN SELECT RAISE(ABORT, 'history_cannot_be_deleted'); END;
