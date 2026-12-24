CREATE TABLE IF NOT EXISTS twiggy_users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE,
  password_hash TEXT,
  profile JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS twiggy_tokens (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES twiggy_users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS twiggy_tokens_user_id_idx ON twiggy_tokens(user_id);

CREATE TABLE IF NOT EXISTS twiggy_carts (
  user_id TEXT PRIMARY KEY REFERENCES twiggy_users(id) ON DELETE CASCADE,
  restaurant_id TEXT,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS twiggy_confirmations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES twiggy_users(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  total NUMERIC NOT NULL,
  requires_reconfirmation BOOLEAN NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS twiggy_confirmations_user_id_idx ON twiggy_confirmations(user_id);

CREATE TABLE IF NOT EXISTS twiggy_orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES twiggy_users(id) ON DELETE CASCADE,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS twiggy_orders_user_id_idx ON twiggy_orders(user_id);

CREATE TABLE IF NOT EXISTS twiggy_events (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS twiggy_events_user_id_idx ON twiggy_events(user_id);

CREATE TABLE IF NOT EXISTS twiggy_groups (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES twiggy_users(id) ON DELETE CASCADE,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS twiggy_groups_owner_user_id_idx ON twiggy_groups(owner_user_id);
