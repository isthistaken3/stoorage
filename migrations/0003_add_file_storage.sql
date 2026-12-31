-- File storage in Backblaze B2: versions, the recycle bin, and the two storage limits.
--
-- The limits are enforced here, by triggers, so no part of the website can skip them:
--   1. All of Stoorage together never holds more than 9,500,000,000 bytes.
--   2. Each person has their own allowance (users.storage_limit_bytes).
-- Space is reserved before an upload starts and becomes "used" when it finishes. SQLite runs
-- one write at a time, so two uploads can never reserve the same space.
-- All sizes are whole numbers of bytes. Nothing existing is deleted or replaced.

-- ---------------------------------------------------------------- Allowance: 2,000,000,000 bytes

UPDATE users SET storage_limit_bytes = 2000000000 WHERE storage_limit_bytes = 2147483648;

-- The column's own default is still 2147483648, because changing it would mean rebuilding `users`.
DROP TRIGGER trg_users_create_storage_usage;
CREATE TRIGGER trg_users_create_storage_usage AFTER INSERT ON users
BEGIN
  INSERT INTO storage_usage (user_id) VALUES (NEW.id);
  UPDATE users SET storage_limit_bytes = 2000000000 WHERE id = NEW.id AND storage_limit_bytes = 2147483648;
END;

-- ---------------------------------------------------------------- Tables

-- The whole service, in one row.
CREATE TABLE storage_totals (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  used_bytes INTEGER NOT NULL DEFAULT 0 CHECK (typeof(used_bytes) = 'integer' AND used_bytes >= 0),
  reserved_bytes INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(reserved_bytes) = 'integer' AND reserved_bytes >= 0),
  -- In the bucket but not anyone's file: database backups, and anything the daily check can't explain.
  unaccounted_bytes INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(unaccounted_bytes) = 'integer' AND unaccounted_bytes >= 0),
  -- Can be lowered, but never raised above 9.5 GB.
  limit_bytes INTEGER NOT NULL DEFAULT 9500000000
    CHECK (typeof(limit_bytes) = 'integer' AND limit_bytes BETWEEN 0 AND 9500000000),
  warning_bytes INTEGER NOT NULL DEFAULT 8500000000
    CHECK (typeof(warning_bytes) = 'integer' AND warning_bytes >= 0),
  urgent_bytes INTEGER NOT NULL DEFAULT 9000000000
    CHECK (typeof(urgent_bytes) = 'integer' AND urgent_bytes >= 0),
  level TEXT NOT NULL DEFAULT 'ok' CHECK (level IN ('ok', 'warning', 'urgent', 'full')),
  -- When the bucket was last compared with this database. Uploads stop if this gets too old.
  checked_at TEXT,
  check_result TEXT CHECK (check_result IS NULL OR json_valid(check_result)),
  backed_up_at TEXT
);
INSERT INTO storage_totals (id) VALUES (1);

-- One row per stored copy of a file. Replacing a file adds a row, and the old copy is kept for a while.
CREATE TABLE file_versions (
  id TEXT PRIMARY KEY NOT NULL,       -- the upload that made it (upload_reservations.id)
  file_id TEXT NOT NULL REFERENCES files (id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  size_bytes INTEGER NOT NULL CHECK (typeof(size_bytes) = 'integer' AND size_bytes >= 0),
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  b2_object_key TEXT NOT NULL UNIQUE,
  b2_version_id TEXT NOT NULL,        -- what Backblaze calls the file ID
  checksum TEXT,                      -- the ETag B2 returned
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  superseded_at TEXT,                 -- when a newer version took over; empty for the current one
  purging_at TEXT                     -- being permanently deleted; can't be undone
);
CREATE INDEX idx_file_versions_file ON file_versions (file_id);
CREATE INDEX idx_file_versions_user ON file_versions (user_id);
CREATE INDEX idx_file_versions_superseded ON file_versions (superseded_at) WHERE superseded_at IS NOT NULL;
CREATE INDEX idx_file_versions_purging ON file_versions (purging_at) WHERE purging_at IS NOT NULL;

-- b2_object_key, b2_file_id, size_bytes and checksum in `files` describe the current version.
ALTER TABLE files ADD COLUMN current_version_id TEXT;
ALTER TABLE files ADD COLUMN content_modified_at TEXT;   -- the date the file had on the person's device
ALTER TABLE files ADD COLUMN last_accessed_at TEXT;
ALTER TABLE files ADD COLUMN download_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE files ADD COLUMN preview_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE files ADD COLUMN trashed_with TEXT;          -- the deleted folder it was inside
ALTER TABLE files ADD COLUMN purging_at TEXT;
CREATE INDEX idx_files_deleted ON files (user_id, deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX idx_files_purging ON files (purging_at) WHERE purging_at IS NOT NULL;

ALTER TABLE folders ADD COLUMN trashed_with TEXT;        -- its own ID if it was the folder deleted
ALTER TABLE folders ADD COLUMN purging_at TEXT;
CREATE INDEX idx_folders_deleted ON folders (user_id, deleted_at) WHERE deleted_at IS NOT NULL;

ALTER TABLE upload_reservations ADD COLUMN mime_type TEXT;
ALTER TABLE upload_reservations ADD COLUMN content_modified_at TEXT;
ALTER TABLE upload_reservations ADD COLUMN replace_file_id TEXT;
ALTER TABLE upload_reservations ADD COLUMN part_size INTEGER;    -- empty for files sent in one piece
ALTER TABLE upload_reservations ADD COLUMN sending_at TEXT;      -- when a one-piece upload last started
ALTER TABLE upload_reservations ADD COLUMN closed_at TEXT;       -- given up; space is freed once B2 is clean

-- ---------------------------------------------------------------- Reserving space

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
    WHEN (SELECT used_bytes + reserved_bytes + NEW.reserved_bytes > storage_limit_bytes
      FROM users JOIN storage_usage ON user_id = users.id
      WHERE users.id = NEW.user_id) THEN RAISE(ABORT, 'user_full')
    WHEN (SELECT count(*) FROM upload_reservations
      WHERE user_id = NEW.user_id AND status = 'pending') >= 20 THEN RAISE(ABORT, 'too_many_uploads')
    -- Tiny files take almost no storage but still fill the database, which has its own free limit.
    WHEN (SELECT file_count FROM storage_usage WHERE user_id = NEW.user_id) >= 10000
      THEN RAISE(ABORT, 'too_many_files')
  END;
END;

CREATE TRIGGER trg_reservations_add AFTER INSERT ON upload_reservations
BEGIN
  UPDATE storage_usage SET reserved_bytes = reserved_bytes + NEW.reserved_bytes,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE user_id = NEW.user_id;
  UPDATE storage_totals SET reserved_bytes = reserved_bytes + NEW.reserved_bytes WHERE id = 1;
END;

-- A finished or released reservation can't change again, so its space is only ever given back once.
CREATE TRIGGER trg_reservations_final BEFORE UPDATE OF status ON upload_reservations
WHEN OLD.status <> 'pending' AND NEW.status <> OLD.status
BEGIN SELECT RAISE(ABORT, 'upload_already_closed'); END;

CREATE TRIGGER trg_reservations_fixed
BEFORE UPDATE OF id, user_id, reserved_bytes, b2_object_key ON upload_reservations
WHEN NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id
  OR NEW.reserved_bytes <> OLD.reserved_bytes OR NEW.b2_object_key <> OLD.b2_object_key
BEGIN SELECT RAISE(ABORT, 'reservation_cannot_change'); END;

CREATE TRIGGER trg_reservations_release AFTER UPDATE OF status ON upload_reservations
WHEN OLD.status = 'pending' AND NEW.status <> 'pending'
BEGIN
  UPDATE storage_usage SET reserved_bytes = reserved_bytes - OLD.reserved_bytes,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE user_id = OLD.user_id;
  UPDATE storage_totals SET reserved_bytes = reserved_bytes - OLD.reserved_bytes WHERE id = 1;
END;

CREATE TRIGGER trg_reservations_keep_open BEFORE DELETE ON upload_reservations
WHEN OLD.status = 'pending'
BEGIN SELECT RAISE(ABORT, 'upload_still_open'); END;

-- ---------------------------------------------------------------- Stored versions

-- A version can only come from a finished upload of exactly the size that was reserved.
CREATE TRIGGER trg_versions_check BEFORE INSERT ON file_versions
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM upload_reservations WHERE id = NEW.id AND user_id = NEW.user_id
      AND status = 'completed' AND reserved_bytes = NEW.size_bytes AND b2_object_key = NEW.b2_object_key)
      THEN RAISE(ABORT, 'no_matching_reservation')
    WHEN NOT EXISTS (SELECT 1 FROM files WHERE id = NEW.file_id AND user_id = NEW.user_id
      AND purging_at IS NULL) THEN RAISE(ABORT, 'file_not_available')
  END;
END;

CREATE TRIGGER trg_versions_add AFTER INSERT ON file_versions
BEGIN
  UPDATE storage_usage SET used_bytes = used_bytes + NEW.size_bytes, file_count = file_count + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE user_id = NEW.user_id;
  UPDATE storage_totals SET used_bytes = used_bytes + NEW.size_bytes WHERE id = 1;
END;

CREATE TRIGGER trg_versions_fixed
BEFORE UPDATE OF id, file_id, user_id, size_bytes, b2_object_key, b2_version_id ON file_versions
WHEN NEW.id <> OLD.id OR NEW.file_id <> OLD.file_id OR NEW.user_id <> OLD.user_id
  OR NEW.size_bytes <> OLD.size_bytes OR NEW.b2_object_key <> OLD.b2_object_key
  OR NEW.b2_version_id <> OLD.b2_version_id
BEGIN SELECT RAISE(ABORT, 'version_cannot_change'); END;

-- ---------------------------------------------------------------- Permanent deletion
-- Always in this order: in the recycle bin, marked, deleted from B2, checked, and only then removed here.

CREATE TRIGGER trg_files_purge_only_trash BEFORE UPDATE OF purging_at ON files
WHEN NEW.purging_at IS NOT NULL AND NEW.deleted_at IS NULL
BEGIN SELECT RAISE(ABORT, 'file_not_in_recycle_bin'); END;

CREATE TRIGGER trg_files_purge_final BEFORE UPDATE OF purging_at, deleted_at ON files
WHEN OLD.purging_at IS NOT NULL AND (NEW.purging_at IS NULL OR NEW.deleted_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'file_already_being_deleted'); END;

CREATE TRIGGER trg_versions_purge_check BEFORE UPDATE OF purging_at ON file_versions
BEGIN
  SELECT CASE
    WHEN OLD.purging_at IS NOT NULL AND NEW.purging_at IS NULL THEN RAISE(ABORT, 'version_already_being_deleted')
    WHEN NEW.purging_at IS NOT NULL AND EXISTS (SELECT 1 FROM files WHERE id = NEW.file_id
      AND current_version_id = NEW.id AND purging_at IS NULL) THEN RAISE(ABORT, 'version_in_use')
  END;
END;

-- A version being deleted can't become the current one.
CREATE TRIGGER trg_files_current_version BEFORE UPDATE OF current_version_id ON files
WHEN NOT EXISTS (SELECT 1 FROM file_versions WHERE id = NEW.current_version_id
  AND file_id = NEW.id AND user_id = NEW.user_id AND purging_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'version_not_available'); END;

CREATE TRIGGER trg_versions_delete_marked BEFORE DELETE ON file_versions
WHEN OLD.purging_at IS NULL
BEGIN SELECT RAISE(ABORT, 'version_not_marked_for_deletion'); END;

CREATE TRIGGER trg_versions_remove AFTER DELETE ON file_versions
BEGIN
  UPDATE storage_usage SET used_bytes = used_bytes - OLD.size_bytes, file_count = file_count - 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE user_id = OLD.user_id;
  UPDATE storage_totals SET used_bytes = used_bytes - OLD.size_bytes WHERE id = 1;
END;

-- ---------------------------------------------------------------- Capacity warnings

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

-- At most one of each notice a day, however often the total goes up and down.
CREATE TRIGGER trg_totals_warn_admins AFTER UPDATE OF level ON storage_totals
WHEN NEW.level <> OLD.level AND NEW.level IN ('warning', 'urgent', 'full')
BEGIN
  INSERT INTO notifications (user_id, type, title, body, link)
  SELECT u.id, 'admin_storage_' || NEW.level,
    CASE NEW.level WHEN 'warning' THEN 'Stoorage is getting full'
      WHEN 'urgent' THEN 'Urgent: Stoorage is almost full'
      ELSE 'Stoorage is full and uploads have stopped' END,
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
    'Stoorage as a whole has run out of room. This isn''t about your own allowance, and your files are safe. '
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
