-- Takes the subscription tables out again. Only for when nobody has ever subscribed: it stops on the second
-- line, changing nothing, if anyone has. After that, use Time Travel instead (see subscription-recovery.md).
-- Put the older code back first, because the newer code needs these tables.
--
--   npx wrangler d1 execute stoorage --remote --file rollback/0006-0007.sql

CREATE TABLE rollback_guard (subscriptions INTEGER CHECK (subscriptions = 0));
INSERT INTO rollback_guard SELECT count(*) FROM subscriptions;
DROP TABLE rollback_guard;

DROP TRIGGER trg_reservations_check;
DROP VIEW storage_entitlements;
DROP VIEW subscription_entitlements;
DROP TABLE subscription_history;
DROP TABLE billing_payment_history;
DROP TABLE billing_payments;
DROP TABLE billing_disputes;
DROP TABLE billing_discrepancies;
DROP TABLE billing_events;
DROP TABLE billing_settings;
DROP TABLE billing_customers;
DROP TABLE subscriptions;
DROP TABLE subscription_plans;
DROP TABLE storage_grants;
DROP TABLE entitlement_changes;

-- As it was in 0003_add_file_storage.sql.
CREATE TRIGGER trg_reservations_check BEFORE INSERT ON upload_reservations
BEGIN
  SELECT CASE
    WHEN NEW.status <> 'pending' THEN RAISE(ABORT, 'reservation_must_start_pending')
    WHEN COALESCE((SELECT checked_at FROM storage_totals WHERE id = 1), '')
      < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-48 hours') THEN RAISE(ABORT, 'usage_unknown')
    WHEN (SELECT used_bytes + reserved_bytes + unaccounted_bytes >= limit_bytes
      OR used_bytes + reserved_bytes + unaccounted_bytes + NEW.reserved_bytes > limit_bytes
      FROM storage_totals WHERE id = 1) THEN RAISE(ABORT, 'service_full')
    WHEN NOT EXISTS (SELECT 1 FROM users JOIN storage_usage ON user_id = users.id
      WHERE users.id = NEW.user_id AND account_status = 'active') THEN RAISE(ABORT, 'account_inactive')
    WHEN (SELECT used_bytes + reserved_bytes + NEW.reserved_bytes > storage_limit_bytes
      FROM users JOIN storage_usage ON user_id = users.id
      WHERE users.id = NEW.user_id) THEN RAISE(ABORT, 'user_full')
    WHEN (SELECT count(*) FROM upload_reservations
      WHERE user_id = NEW.user_id AND status = 'pending') >= 20 THEN RAISE(ABORT, 'too_many_uploads')
    WHEN (SELECT file_count FROM storage_usage WHERE user_id = NEW.user_id) >= 10000
      THEN RAISE(ABORT, 'too_many_files')
  END;
END;

-- 0008 is included because it adds to these tables. Its change to storage_totals stays, and doesn't mind being made again.
DELETE FROM d1_migrations WHERE name IN ('0006_add_subscriptions.sql', '0007_verify_subscriptions.sql', '0008_custom_sizes.sql');
