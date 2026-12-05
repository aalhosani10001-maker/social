CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, platform TEXT NOT NULL, name TEXT, handle TEXT,
  token TEXT, followers INTEGER DEFAULT 0, linked_at INTEGER, meta TEXT,
  cursor TEXT, archive_done INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, platform TEXT NOT NULL, type TEXT,
  caption TEXT, permalink TEXT, created_at INTEGER,
  views INTEGER DEFAULT 0, reach INTEGER DEFAULT 0, likes INTEGER DEFAULT 0,
  comments INTEGER DEFAULT 0, shares INTEGER DEFAULT 0, saves INTEGER DEFAULT 0,
  insights_done INTEGER DEFAULT 0, updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_posts_acc ON posts(account_id, created_at);
CREATE TABLE IF NOT EXISTS snapshots (
  post_id TEXT NOT NULL, t INTEGER NOT NULL, views INTEGER, likes INTEGER,
  comments INTEGER, shares INTEGER, saves INTEGER, PRIMARY KEY (post_id, t)
);
DROP INDEX IF EXISTS idx_posts_pending;
CREATE INDEX IF NOT EXISTS idx_posts_pend ON posts(account_id, created_at) WHERE insights_done=0;
CREATE INDEX IF NOT EXISTS idx_posts_time ON posts(created_at);
