CREATE TABLE IF NOT EXISTS shops (
  shop TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  installed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
