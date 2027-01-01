-- The product is now called Kivero Storage. These two triggers write notices that people read, so they are
-- made again with the new name. Nothing else about them changes, and no stored data is touched.

DROP TRIGGER trg_totals_warn_admins;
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

DROP TRIGGER trg_totals_tell_everyone;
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
