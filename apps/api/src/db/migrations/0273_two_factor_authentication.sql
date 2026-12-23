-- Two-factor authentication: authenticator apps (TOTP), passkeys and recovery codes
-- (apps/api/src/services/two-factor/).
--
-- users.two_factor_enabled: 1 while the account has at least one confirmed second factor. Read
-- with the session on every request (a BetterAuth user field), so enforcing the sign-in gate costs
-- no extra query. Default 0: every existing account keeps signing in exactly as before.
--
-- sessions.two_factor_verified_at / two_factor_method: when, and with what, this session proved a
-- second factor. NULL on a session of a user with two_factor_enabled = 1 means the session is
-- waiting for the second factor and may only read itself, sign out and answer the challenge.
-- Method 'credential' marks sessions SAM created from a credential minted under a verified
-- session (token-login, CLI device flow, agent sign-in): they pass the sign-in gate but never
-- count as a recent second factor for step-up checks.
--
-- Additive only: three nullable/defaulted columns and four new tables whose rows cascade away with
-- their user. No existing row changes.
ALTER TABLE users ADD COLUMN two_factor_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN two_factor_verified_at INTEGER;
ALTER TABLE sessions ADD COLUMN two_factor_method TEXT;

-- One authenticator app per user. The secret is AES-GCM encrypted with ENCRYPTION_KEY.
-- confirmed_at is NULL until the user proves the app works; an unconfirmed row is a setup in
-- progress and never counts as a factor. last_used_step refuses a replayed code.
CREATE TABLE user_totp_factors (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_ciphertext TEXT NOT NULL,
  secret_iv TEXT NOT NULL,
  confirmed_at INTEGER,
  last_used_step INTEGER,
  created_at INTEGER NOT NULL
);

-- WebAuthn credentials registered as a second factor. credential_id and public_key are
-- base64url. counter is the authenticator's signature counter (0 for most passkeys).
CREATE TABLE user_passkeys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  device_type TEXT,
  backed_up INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX idx_user_passkeys_user_id ON user_passkeys(user_id);
-- A credential can belong to one account only.
CREATE UNIQUE INDEX idx_user_passkeys_credential_id ON user_passkeys(credential_id);

-- Single-use recovery codes, stored only as keyed hashes.
CREATE TABLE user_recovery_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_user_recovery_codes_user_hash ON user_recovery_codes(user_id, code_hash);

-- Consecutive failed second-factor attempts per user, across sessions. Updated with single atomic
-- statements; a success clears the row.
CREATE TABLE user_two_factor_attempts (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  failed_count INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER,
  updated_at INTEGER NOT NULL
);
