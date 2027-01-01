-- For the file browser: stars, feedback ratings, and indexes for the lists on the Home page.
-- Only adds things. Each index covers just the rows its list needs, to save database writes.

ALTER TABLE files ADD COLUMN starred_at TEXT;
ALTER TABLE folders ADD COLUMN starred_at TEXT;
CREATE INDEX idx_files_starred ON files (user_id, starred_at) WHERE starred_at IS NOT NULL;
CREATE INDEX idx_folders_starred ON folders (user_id, starred_at) WHERE starred_at IS NOT NULL;

CREATE INDEX idx_files_uploaded ON files (user_id, created_at);
CREATE INDEX idx_files_accessed ON files (user_id, last_accessed_at) WHERE last_accessed_at IS NOT NULL;
-- How often each file has really been downloaded or previewed.
CREATE INDEX idx_files_most_used ON files (user_id, download_count + preview_count)
  WHERE download_count + preview_count > 0;

ALTER TABLE feedback ADD COLUMN rating INTEGER CHECK (rating IS NULL OR rating BETWEEN 1 AND 5);
