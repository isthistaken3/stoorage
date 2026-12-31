-- Early-access sign-ups from /interest.
--
-- The live database already has an `interest` table that was made by hand, without
-- constraints. SQLite can't add those to an existing table, so this builds the real
-- table and copies any rows across. If a row doesn't fit, the migration stops and
-- nothing is changed.

-- On a new (local) database, start from the same hand-made table.
CREATE TABLE IF NOT EXISTS interest (
  id INTEGER PRIMARY KEY, name TEXT, email TEXT, intended_use TEXT, storage_needed TEXT,
  current_provider TEXT, motivation TEXT, wants_to_test INTEGER, message TEXT, status TEXT, created_at TEXT
);

ALTER TABLE interest RENAME TO interest_untracked;

CREATE TABLE interest (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  email TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(email) BETWEEN 3 AND 254),
  intended_use TEXT NOT NULL,
  storage_needed TEXT NOT NULL,
  current_provider TEXT,
  motivation TEXT CHECK (length(motivation) <= 500),
  wants_to_test TEXT NOT NULL DEFAULT 'not_answered'
    CHECK (wants_to_test IN ('yes', 'maybe', 'no', 'not_answered')),
  message TEXT,
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'contacted', 'testing', 'converted', 'declined')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO interest (
  id, name, email, intended_use, storage_needed, current_provider,
  motivation, wants_to_test, message, status, created_at
)
SELECT
  id, name, lower(trim(email)), intended_use, storage_needed, current_provider, motivation,
  CASE lower(CAST(wants_to_test AS TEXT))
    WHEN '1' THEN 'yes' WHEN 'yes' THEN 'yes'
    WHEN '0' THEN 'no' WHEN 'no' THEN 'no'
    WHEN 'maybe' THEN 'maybe'
    ELSE 'not_answered'
  END,
  message, COALESCE(status, 'new'), COALESCE(created_at, CURRENT_TIMESTAMP)
FROM interest_untracked;

DROP TABLE interest_untracked;

-- For working through the list by status, oldest first. (UNIQUE already indexes email.)
CREATE INDEX idx_interest_status_created_at ON interest (status, created_at);
