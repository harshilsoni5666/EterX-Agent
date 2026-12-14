-- Schema for EterX-Connect central switchboard on Cloudflare D1
CREATE TABLE IF NOT EXISTS users (
  google_sub TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT,
  picture TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tunnels (
  user_sub TEXT PRIMARY KEY,
  tunnel_id TEXT NOT NULL,
  tunnel_name TEXT NOT NULL,
  hostname TEXT NOT NULL UNIQUE,
  dns_record_id TEXT NOT NULL,
  tunnel_token_enc TEXT NOT NULL,
  connect_secret_enc TEXT,
  desktop_name TEXT,
  desktop_id TEXT,
  desktop_port INTEGER,
  online INTEGER NOT NULL DEFAULT 0,
  last_active_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tunnels_last_active ON tunnels(last_active_at);

CREATE TABLE IF NOT EXISTS oauth_transactions (
  state TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  poll_token_hash TEXT,
  redirect_uri TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  exchange_code_hash TEXT,
  error_message TEXT,
  user_sub TEXT,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_poll ON oauth_transactions(poll_token_hash);
CREATE INDEX IF NOT EXISTS idx_oauth_expires ON oauth_transactions(expires_at);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_sub TEXT NOT NULL,
  client_type TEXT NOT NULL,
  device_name TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_sub);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
