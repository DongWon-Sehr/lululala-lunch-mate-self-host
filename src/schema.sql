PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS users (
  id               TEXT PRIMARY KEY,
  email            TEXT NOT NULL UNIQUE,
  name             TEXT NOT NULL,
  department       TEXT NOT NULL DEFAULT 'Not Assigned',
  status           TEXT NOT NULL DEFAULT 'PENDING'
                   CHECK (status IN ('PENDING','APPROVED','REJECTED','DISABLED','DELETED')),
  role             TEXT NOT NULL DEFAULT 'MEMBER' CHECK (role IN ('SUPER_ADMIN','ADMIN','MEMBER','GUEST')),
  provider         TEXT CHECK (provider IN ('google','fake')),
  provider_user_id TEXT,
  slack_id         TEXT,
  approved_by      TEXT REFERENCES users(id),
  approved_at      TEXT,
  last_login_at    TEXT,
  photo_url        TEXT,  -- Google profile picture (https://*.googleusercontent.com only)
  expires_on       TEXT,  -- GUEST only: last usable day YYYY-MM-DD (KST); NULL = no end (seeded guests)
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash          TEXT NOT NULL UNIQUE,
  expires_at          TEXT NOT NULL,
  absolute_expires_at TEXT NOT NULL,
  revoked_at          TEXT,
  ip                  TEXT,
  user_agent          TEXT,
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS excluded (
  id         TEXT PRIMARY KEY,
  email      TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurant (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  category       TEXT NOT NULL DEFAULT '기타',
  tag            TEXT NOT NULL DEFAULT '',
  signature_menu TEXT NOT NULL DEFAULT '',
  price          INTEGER NOT NULL DEFAULT 0,
  location       TEXT NOT NULL DEFAULT '',
  enabled        INTEGER NOT NULL DEFAULT 1,
  created_by     TEXT NOT NULL DEFAULT 'SYSTEM',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS menu (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  name          TEXT NOT NULL,
  price         INTEGER NOT NULL DEFAULT 0 CHECK (price >= 0),
  is_signature  INTEGER NOT NULL DEFAULT 0,
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_by    TEXT NOT NULL DEFAULT 'SYSTEM',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_menu_restaurant ON menu(restaurant_id);

CREATE TABLE IF NOT EXISTS review (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  rate          INTEGER NOT NULL CHECK (rate BETWEEN 1 AND 5),
  comment       TEXT NOT NULL,
  user_name     TEXT NOT NULL,
  user_email    TEXT NOT NULL DEFAULT '',
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_restaurant ON review(restaurant_id);

CREATE TABLE IF NOT EXISTS likes (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  user_email    TEXT NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE (restaurant_id, user_email)
);

CREATE TABLE IF NOT EXISTS tutorial (
  id         TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  feature    TEXT NOT NULL,
  dismissed  INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (email, feature)
);
