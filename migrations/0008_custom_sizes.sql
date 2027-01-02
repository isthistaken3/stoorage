-- Storage in any whole number of GB, and a service limit that can be raised when it's time.
--
-- The limit for the whole service STAYS at whatever it is now (9.5 GB). Only the rule that it could never be raised
-- is gone, so that an administrator can raise it on the Settings page, without another migration. Do that only after
-- raising Backblaze's own cap. See backblaze-setup.md.

-- Which subscription an upgrade took over from. Together, the two rows are the record of the new agreement.
ALTER TABLE subscriptions ADD COLUMN replaces_subscription_id TEXT REFERENCES subscriptions (id) ON DELETE RESTRICT;
CREATE TRIGGER trg_subscriptions_replaces_fixed BEFORE UPDATE OF replaces_subscription_id ON subscriptions
WHEN NEW.replaces_subscription_id IS NOT OLD.replaces_subscription_id
BEGIN SELECT RAISE(ABORT, 'subscription_cannot_change'); END;

-- SQLite can't change a CHECK, so the table is made again with the same single row. It isn't renamed, because
-- triggers on other tables use it by name.
CREATE TABLE storage_totals_kept AS SELECT * FROM storage_totals;
DROP TABLE storage_totals;
CREATE TABLE storage_totals (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  used_bytes INTEGER NOT NULL DEFAULT 0 CHECK (typeof(used_bytes) = 'integer' AND used_bytes >= 0),
  reserved_bytes INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(reserved_bytes) = 'integer' AND reserved_bytes >= 0),
  unaccounted_bytes INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(unaccounted_bytes) = 'integer' AND unaccounted_bytes >= 0),
  -- At most 1,000 TB, which is only there to catch typing mistakes.
  limit_bytes INTEGER NOT NULL DEFAULT 9500000000
    CHECK (typeof(limit_bytes) = 'integer' AND limit_bytes BETWEEN 0 AND 1000000000000000),
  warning_bytes INTEGER NOT NULL DEFAULT 8500000000
    CHECK (typeof(warning_bytes) = 'integer' AND warning_bytes >= 0),
  urgent_bytes INTEGER NOT NULL DEFAULT 9000000000
    CHECK (typeof(urgent_bytes) = 'integer' AND urgent_bytes >= 0),
  level TEXT NOT NULL DEFAULT 'ok' CHECK (level IN ('ok', 'warning', 'urgent', 'full')),
  checked_at TEXT,
  check_result TEXT CHECK (check_result IS NULL OR json_valid(check_result)),
  backed_up_at TEXT
);
INSERT INTO storage_totals (id, used_bytes, reserved_bytes, unaccounted_bytes, limit_bytes, warning_bytes, urgent_bytes, level, checked_at, check_result, backed_up_at)
  SELECT id, used_bytes, reserved_bytes, unaccounted_bytes, limit_bytes, warning_bytes, urgent_bytes, level, checked_at, check_result, backed_up_at FROM storage_totals_kept;
DROP TABLE storage_totals_kept;

-- These went away with the table. They're the same as in 0003 and 0005.
CREATE TRIGGER trg_totals_level
AFTER UPDATE OF used_bytes, reserved_bytes, unaccounted_bytes, limit_bytes, warning_bytes, urgent_bytes
ON storage_totals
BEGIN
  UPDATE storage_totals SET level = CASE
    WHEN used_bytes + reserved_bytes + unaccounted_bytes >= limit_bytes THEN 'full'
    WHEN used_bytes + reserved_bytes + unaccounted_bytes >= urgent_bytes THEN 'urgent'
    WHEN used_bytes + reserved_bytes + unaccounted_bytes >= warning_bytes THEN 'warning'
    ELSE 'ok' END
  WHERE id = 1;
END;

CREATE TRIGGER trg_totals_warn_admins AFTER UPDATE OF level ON storage_totals
WHEN NEW.level <> OLD.level AND NEW.level IN ('warning', 'urgent', 'full')
BEGIN
  INSERT INTO notifications (user_id, type, title, body, link)
  SELECT u.id, 'admin_storage_' || NEW.level,
    CASE NEW.level WHEN 'warning' THEN 'Kivero Storage is getting full'
      WHEN 'urgent' THEN 'Urgent: Kivero Storage is almost full'
      ELSE 'Kivero Storage is full and uploads have stopped' END,
    'All files, old versions, recycle bins, backups and uploads in progress now add up to '
      || (NEW.used_bytes + NEW.reserved_bytes + NEW.unaccounted_bytes) || ' of ' || NEW.limit_bytes || ' bytes.',
    '/files'
  FROM users u WHERE u.role = 'admin' AND NOT EXISTS (SELECT 1 FROM notifications n
    WHERE n.user_id = u.id AND n.type = 'admin_storage_' || NEW.level
      AND (n.read_at IS NULL OR n.created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')));
END;

CREATE TRIGGER trg_totals_tell_everyone AFTER UPDATE OF level ON storage_totals
WHEN NEW.level = 'full' AND OLD.level <> 'full'
BEGIN
  INSERT INTO notifications (user_id, type, title, body, link)
  SELECT u.id, 'storage_full', 'New uploads are paused',
    'Kivero Storage as a whole has run out of room. This isn''t about your own allowance, and your files are safe. '
      || 'You can still open, download and delete them.', '/donate'
  FROM users u WHERE NOT EXISTS (SELECT 1 FROM notifications n
    WHERE n.user_id = u.id AND n.type = 'storage_full'
      AND (n.read_at IS NULL OR n.created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')));
END;

CREATE TRIGGER trg_totals_room_again AFTER UPDATE OF level ON storage_totals
WHEN OLD.level = 'full' AND NEW.level <> 'full'
BEGIN
  UPDATE notifications SET read_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE type = 'storage_full' AND read_at IS NULL;
END;
