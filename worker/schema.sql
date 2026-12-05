CREATE TABLE IF NOT EXISTS accounts(
  id TEXT PRIMARY KEY,          -- platform:native_id
  platform TEXT NOT NULL,       -- ig | fb | tt | x
  native_id TEXT NOT NULL,
  name TEXT, username TEXT,
  followers INTEGER DEFAULT 0,
  token TEXT,                   -- access token (never sent to the browser)
  linked_at INTEGER NOT NULL,
  archive_done INTEGER DEFAULT 0,
  last_sync INTEGER,
  cursor TEXT
);
CREATE TABLE IF NOT EXISTS posts(
  id TEXT PRIMARY KEY,          -- platform:native_post_id
  account_id TEXT NOT NULL,
  type TEXT, title TEXT, permalink TEXT,
  created INTEGER NOT NULL,     -- unix seconds
  views INTEGER DEFAULT 0, likes INTEGER DEFAULT 0, comments INTEGER DEFAULT 0,
  shares INTEGER DEFAULT 0, saves INTEGER DEFAULT 0, reach INTEGER DEFAULT 0,
  updated INTEGER
);
CREATE INDEX IF NOT EXISTS posts_acct ON posts(account_id, created);
CREATE TABLE IF NOT EXISTS snapshots(
  post_id TEXT NOT NULL, at INTEGER NOT NULL,
  views INTEGER, likes INTEGER, comments INTEGER, shares INTEGER, saves INTEGER,
  PRIMARY KEY(post_id, at)
);
CREATE TABLE IF NOT EXISTS followers_log(account_id TEXT, day TEXT, followers INTEGER, PRIMARY KEY(account_id, day));
