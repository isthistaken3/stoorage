-- Accounts, sign-in, files and storage tracking.
--
-- Only adds new tables: `interest` is not touched, and nothing is dropped. If any of these
-- tables already exists, the migration stops and nothing is changed.
--
-- Sizes are whole bytes. Times are UTC text, like 2026-12-31T20:00:00.000Z.
-- The columns marked "Better Auth" are read and written by that library; the Worker's auth
-- settings map its own names (user, account, emailVerified...) to the names used here.

-- Better Auth, plus Stoorage's own account columns.
CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(email) BETWEEN 3 AND 254),
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  display_name TEXT NOT NULL,
  profile_image_url TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_login_at TEXT,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  account_status TEXT NOT NULL DEFAULT 'active'
    CHECK (account_status IN ('active', 'suspended', 'pending_deletion')),
  subscription_status TEXT NOT NULL DEFAULT 'free'
    CHECK (subscription_status IN ('free', 'trialing', 'active', 'past_due', 'canceled')),
  -- This person's allowance: 2 GB (2 x 1024^3) unless changed. How much is used is in storage_usage.
  storage_limit_bytes INTEGER NOT NULL DEFAULT 2147483648
    CHECK (typeof(storage_limit_bytes) = 'integer' AND storage_limit_bytes >= 0)
);

-- Better Auth `account`: one row per way of signing in (password, Google, Microsoft, Apple).
CREATE TABLE auth_identities (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,          -- credential, google, microsoft or apple
  provider_account_id TEXT NOT NULL,  -- the person's permanent ID at that provider
  password_hash TEXT,                 -- only for provider_id = 'credential'; never a plain password
  access_token TEXT,
  refresh_token TEXT,
  id_token TEXT,
  access_token_expires_at TEXT,
  refresh_token_expires_at TEXT,
  scope TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (provider_id, provider_account_id)
);
CREATE INDEX idx_auth_identities_user_id ON auth_identities (user_id);

-- Better Auth `session`: one row per signed-in browser.
CREATE TABLE sessions (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_sessions_user_id ON sessions (user_id);
CREATE INDEX idx_sessions_expires_at ON sessions (expires_at);

-- Better Auth passkey plugin.
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT,
  credential_id TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL,
  device_type TEXT NOT NULL,
  backed_up INTEGER NOT NULL CHECK (backed_up IN (0, 1)),
  transports TEXT,
  aaguid TEXT,
  created_at TEXT
);
CREATE INDEX idx_passkeys_user_id ON passkeys (user_id);

-- Better Auth `verification`: short-lived email, password-reset and OAuth values.
CREATE TABLE auth_verifications (
  id TEXT PRIMARY KEY NOT NULL,
  identifier TEXT NOT NULL,
  value TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_auth_verifications_identifier ON auth_verifications (identifier);

-- Better Auth `rateLimit`: counts sign-in attempts. Memory isn't shared between Workers.
CREATE TABLE auth_rate_limits (
  id TEXT PRIMARY KEY NOT NULL,
  key TEXT NOT NULL UNIQUE,
  count INTEGER NOT NULL,
  last_request INTEGER NOT NULL       -- milliseconds since 1970
);

-- A folder with no parent is at the top level.
CREATE TABLE folders (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  parent_id TEXT,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT,
  CHECK (parent_id IS NOT id),
  UNIQUE (id, user_id),
  -- Including user_id means a folder can't be put inside someone else's.
  FOREIGN KEY (parent_id, user_id) REFERENCES folders (id, user_id)
);
CREATE INDEX idx_folders_parent ON folders (parent_id, user_id);
CREATE UNIQUE INDEX idx_folders_unique_name
  ON folders (user_id, COALESCE(parent_id, ''), name COLLATE NOCASE) WHERE deleted_at IS NULL;

-- One row per finished upload. The contents are in Backblaze B2.
CREATE TABLE files (
  id TEXT PRIMARY KEY NOT NULL,
  -- RESTRICT: remove someone's files from B2 before deleting their account, or the stored
  -- copies would be left behind with nothing pointing to them.
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  folder_id TEXT,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
  size_bytes INTEGER NOT NULL CHECK (typeof(size_bytes) = 'integer' AND size_bytes >= 0),
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  b2_object_key TEXT NOT NULL UNIQUE,
  b2_file_id TEXT,
  checksum TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT,                    -- in the trash; still counts as used storage
  FOREIGN KEY (folder_id, user_id) REFERENCES folders (id, user_id)
);
CREATE INDEX idx_files_folder ON files (folder_id, user_id);
CREATE UNIQUE INDEX idx_files_unique_name
  ON files (user_id, COALESCE(folder_id, ''), name COLLATE NOCASE) WHERE deleted_at IS NULL;

-- Running totals, so checking the allowance doesn't mean adding up every file.
CREATE TABLE storage_usage (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  used_bytes INTEGER NOT NULL DEFAULT 0 CHECK (typeof(used_bytes) = 'integer' AND used_bytes >= 0),
  reserved_bytes INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(reserved_bytes) = 'integer' AND reserved_bytes >= 0),
  file_count INTEGER NOT NULL DEFAULT 0 CHECK (file_count >= 0),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Every new account starts with a usage row, however it was created.
CREATE TRIGGER trg_users_create_storage_usage AFTER INSERT ON users
BEGIN
  INSERT INTO storage_usage (user_id) VALUES (NEW.id);
END;

-- Space held while an upload is in progress, so several at once can't exceed the allowance.
CREATE TABLE upload_reservations (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  folder_id TEXT,
  file_name TEXT NOT NULL CHECK (length(file_name) BETWEEN 1 AND 255),
  reserved_bytes INTEGER NOT NULL
    CHECK (typeof(reserved_bytes) = 'integer' AND reserved_bytes >= 0),
  b2_object_key TEXT NOT NULL UNIQUE,
  b2_upload_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'completed', 'canceled', 'expired')),
  file_id TEXT REFERENCES files (id) ON DELETE SET NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (folder_id, user_id) REFERENCES folders (id, user_id)
);
CREATE INDEX idx_upload_reservations_user_id ON upload_reservations (user_id);
CREATE INDEX idx_upload_reservations_folder ON upload_reservations (folder_id, user_id);
CREATE INDEX idx_upload_reservations_file_id ON upload_reservations (file_id);
CREATE INDEX idx_upload_reservations_status_expires_at ON upload_reservations (status, expires_at);

CREATE TABLE feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  category TEXT NOT NULL DEFAULT 'general'
    CHECK (category IN ('general', 'bug', 'feature_request', 'praise')),
  message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 5000),
  page TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'reviewed', 'resolved', 'closed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_feedback_user_id ON feedback (user_id);
CREATE INDEX idx_feedback_status_created_at ON feedback (status, created_at);

CREATE TABLE file_access_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id TEXT NOT NULL REFERENCES files (id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users (id) ON DELETE SET NULL,  -- empty if they weren't signed in
  action TEXT NOT NULL
    CHECK (action IN ('uploaded', 'viewed', 'downloaded', 'renamed', 'moved', 'trashed', 'restored')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_file_access_history_file ON file_access_history (file_id, created_at);
CREATE INDEX idx_file_access_history_user ON file_access_history (user_id, created_at);

CREATE TABLE notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  link TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_notifications_user_created_at ON notifications (user_id, created_at);

-- Security and administrator actions. Kept after an account is deleted, without the user link.
CREATE TABLE audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  action TEXT NOT NULL,               -- such as user.suspended or storage_limit.changed
  target_type TEXT,
  target_id TEXT,
  ip_address TEXT,
  metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_audit_logs_actor ON audit_logs (actor_user_id, created_at);
CREATE INDEX idx_audit_logs_target ON audit_logs (target_type, target_id);
CREATE INDEX idx_audit_logs_created_at ON audit_logs (created_at);
