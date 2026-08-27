CREATE TABLE IF NOT EXISTS rsvp (
  session_id TEXT NOT NULL,
  name       TEXT NOT NULL,
  role       TEXT NOT NULL DEFAULT 'skater',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (session_id, name)
);
CREATE INDEX IF NOT EXISTS rsvp_session ON rsvp (session_id);
