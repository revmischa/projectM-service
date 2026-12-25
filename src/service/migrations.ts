/**
 * Only add to the end, and never change one that has been released. The version
 * before this one keeps running for a moment during a deploy, so a migration may
 * only add things, and new columns are nullable or have a default.
 */
export const MIGRATIONS = [
  `CREATE TABLE accounts (
     id TEXT PRIMARY KEY,
     key_hash TEXT NOT NULL UNIQUE,
     credits INTEGER NOT NULL DEFAULT 0 CHECK (credits >= 0),
     ip TEXT NOT NULL,
     created_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX accounts_by_ip ON accounts (ip, created_at);
   CREATE TABLE credit_entries (
     -- Doubles as protection against applying the same thing twice.
     reference TEXT PRIMARY KEY,
     account_id TEXT NOT NULL REFERENCES accounts (id),
     amount INTEGER NOT NULL,
     created_at INTEGER NOT NULL
   ) STRICT;
   CREATE TABLE uploads (
     id TEXT PRIMARY KEY,
     account_id TEXT NOT NULL REFERENCES accounts (id),
     created_at INTEGER NOT NULL,
     deleted_at INTEGER
   ) STRICT;
   CREATE INDEX uploads_by_account ON uploads (account_id, created_at);
   CREATE TABLE renders (
     id TEXT PRIMARY KEY,
     account_id TEXT NOT NULL REFERENCES accounts (id),
     upload_id TEXT NOT NULL REFERENCES uploads (id),
     spec TEXT NOT NULL,
     selection TEXT NOT NULL,
     presets TEXT,
     status TEXT NOT NULL DEFAULT 'queued'
       CHECK (status IN ('queued', 'rendering', 'done', 'failed')),
     error TEXT,
     credits INTEGER NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0,
     duration_seconds REAL,
     ip TEXT NOT NULL,
     idempotency_key TEXT,
     created_at INTEGER NOT NULL,
     finished_at INTEGER,
     expires_at INTEGER,
     UNIQUE (account_id, idempotency_key)
   ) STRICT;
   CREATE INDEX renders_by_account ON renders (account_id, created_at);
   CREATE INDEX renders_by_status ON renders (status, created_at);
   CREATE INDEX renders_by_time ON renders (created_at);
   CREATE INDEX renders_by_ip ON renders (ip, created_at);`,
  `ALTER TABLE uploads ADD COLUMN ip TEXT NOT NULL DEFAULT '';
   CREATE INDEX uploads_by_ip ON uploads (ip, created_at);`,
  // How often rendering started, which can be several times for one video.
  `ALTER TABLE renders ADD COLUMN tries INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE accounts ADD COLUMN credits_owed INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE purchases (
     payment TEXT PRIMARY KEY,
     account_id TEXT NOT NULL REFERENCES accounts (id),
     credits INTEGER NOT NULL,
     -- Credits that belong to the part of the payment that was refunded.
     refunded INTEGER NOT NULL DEFAULT 0,
     disputed INTEGER NOT NULL DEFAULT 0,
     disputed_at INTEGER NOT NULL DEFAULT 0
   ) STRICT;`,
  // Which worker has a render, and until when it is taken to be alive.
  `ALTER TABLE renders ADD COLUMN owner TEXT;
   ALTER TABLE renders ADD COLUMN lease_until INTEGER;
   UPDATE renders SET owner = '', lease_until = 0 WHERE status = 'rendering';`,
  // Each time something was rendered, for the limits on that. Replaces renders.tries, which
  // didn't say when. The ones so far get the best guess.
  `CREATE TABLE render_tries (
     id INTEGER PRIMARY KEY,
     render_id TEXT NOT NULL REFERENCES renders (id),
     started_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX render_tries_by_time ON render_tries (started_at);
   CREATE INDEX render_tries_by_render ON render_tries (render_id);
   WITH RECURSIVE numbers (n) AS (
     SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < (SELECT max(tries) FROM renders)
   )
   INSERT INTO render_tries (render_id, started_at)
     SELECT renders.id, coalesce(finished_at, created_at) FROM renders JOIN numbers ON n <= tries;`,
  // Each refund and dispute on its own, also ones of payments we don't know (yet). They replace
  // purchases.refunded and purchases.disputed, which still count for what is in there.
  `ALTER TABLE purchases ADD COLUMN amount INTEGER NOT NULL DEFAULT 500;
   CREATE TABLE refunds (
     id TEXT PRIMARY KEY,
     payment TEXT NOT NULL,
     amount INTEGER NOT NULL,
     failed INTEGER NOT NULL,
     heard_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX refunds_by_payment ON refunds (payment);
   CREATE TABLE disputes (
     id TEXT PRIMARY KEY,
     payment TEXT NOT NULL,
     held INTEGER NOT NULL,
     -- When the provider says that this was so.
     at INTEGER NOT NULL,
     heard_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX disputes_by_payment ON disputes (payment);
   -- Payment pages that may still be open.
   CREATE TABLE checkouts (
     id TEXT PRIMARY KEY,
     account_id TEXT NOT NULL REFERENCES accounts (id),
     created_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX checkouts_by_account ON checkouts (account_id);`,
  `ALTER TABLE renders ADD COLUMN request_hash TEXT;`,
  `CREATE TABLE sessions (
     token_hash TEXT PRIMARY KEY,
     account_id TEXT REFERENCES accounts (id),
     expires_at INTEGER NOT NULL,
     signed_in_at INTEGER,
     -- What an answer to a sign-in that has been started has to match.
     challenge TEXT,
     challenge_expires_at INTEGER
   ) STRICT;
   CREATE INDEX sessions_by_account ON sessions (account_id);
   CREATE TABLE passkeys (
     id TEXT PRIMARY KEY,
     account_id TEXT NOT NULL REFERENCES accounts (id),
     public_key BLOB NOT NULL,
     counter INTEGER NOT NULL,
     transports TEXT NOT NULL,
     created_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX passkeys_by_account ON passkeys (account_id);
   -- Who someone is at Google, or at another provider.
   CREATE TABLE identities (
     provider TEXT NOT NULL,
     subject TEXT NOT NULL,
     account_id TEXT NOT NULL REFERENCES accounts (id),
     created_at INTEGER NOT NULL,
     PRIMARY KEY (provider, subject),
     UNIQUE (account_id, provider)
   ) STRICT;
   -- Where everything of a closed account went. Payments may still arrive for it.
   ALTER TABLE accounts ADD COLUMN moved_to TEXT REFERENCES accounts (id);
   CREATE INDEX accounts_by_moved_to ON accounts (moved_to);
   -- The key it had, for a browser that didn't hear back and tries to move it again.
   ALTER TABLE accounts ADD COLUMN moved_key_hash TEXT;
   CREATE INDEX accounts_by_moved_key ON accounts (moved_key_hash);
   -- Credits to give back if it fails, if that isn't what it cost.
   ALTER TABLE renders ADD COLUMN refundable INTEGER;`,
  `-- How much was sent to everyone. Days are counted from 1970, in UTC.
   CREATE TABLE sent (
     day INTEGER PRIMARY KEY,
     bytes INTEGER NOT NULL
   ) STRICT;`,
  `-- How much room the video takes, for as long as it is there.
   ALTER TABLE renders ADD COLUMN bytes INTEGER;
   CREATE INDEX renders_stored ON renders (account_id, bytes) WHERE expires_at IS NOT NULL;`,
];
