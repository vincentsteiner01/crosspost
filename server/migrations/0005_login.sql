-- Crosspost's own sign-in (Google) and invitations. Before, the first connected social
-- account named the user – two people connecting the same account would have shared
-- one area. Now the Google account names the user; social accounts are only connected.

ALTER TABLE users ADD COLUMN google_sub TEXT;
ALTER TABLE users ADD COLUMN email TEXT;
ALTER TABLE users ADD COLUMN name TEXT;
-- owner: invites people and may block them · member: invited
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member';
ALTER TABLE users ADD COLUMN invited_by TEXT;
ALTER TABLE users ADD COLUMN last_login INTEGER;
-- Blocked by the owner: no sign-in, workflows and posts pause.
ALTER TABLE users ADD COLUMN disabled_at INTEGER;
CREATE UNIQUE INDEX users_google ON users (google_sub);
CREATE INDEX sessions_user ON sessions (user_id);

-- A link the owner hands out; used once, valid 14 days. Only the SHA-256 of its code is stored.
CREATE TABLE invites (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_by TEXT,
  used_at INTEGER
);

-- Whoever has used Crosspost so far set it up: they become its owner and invite the others.
-- They keep their area – their first Google sign-in in a browser that already has it takes it over.
UPDATE users SET role = 'owner' WHERE id = (SELECT id FROM users ORDER BY created_at LIMIT 1);
-- Only the browser sessions from before this change may take an area over (never the iPhone
-- Shortcut's key, never a session made later). They keep working until then.
UPDATE sessions SET label = 'legacy' WHERE label IS NULL OR label = 'web';
