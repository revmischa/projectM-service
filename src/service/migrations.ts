/**
 * One statement each, and only add to the end once there is a release. Every statement is tried again
 * if something got in its way, so what makes something needs IF NOT EXISTS. The version before this one keeps
 * running for a moment during a deploy, so a migration may only add things, and new columns are
 * nullable or have a default.
 *
 * All of it has to work in Aurora DSQL too, which has fewer types and options than Postgres.
 * `CREATE INDEX` becomes `CREATE INDEX ASYNC` there. Times are in milliseconds.
 */
export const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS accounts (
     id text PRIMARY KEY,
     key_hash text NOT NULL UNIQUE,
     credits bigint NOT NULL DEFAULT 0 CHECK (credits >= 0),
     credits_owed bigint NOT NULL DEFAULT 0,
     -- The home, and the network around it. Both are forgotten after a day.
     ip text NOT NULL,
     area text NOT NULL,
     created_at bigint NOT NULL,
     -- Where everything of a closed account went. Payments may still arrive for it.
     moved_to text,
     -- The key it had, for a browser that didn't hear back and tries to move it again.
     moved_key_hash text
   )`,
  'CREATE INDEX IF NOT EXISTS accounts_by_ip ON accounts (ip, created_at)',
  'CREATE INDEX IF NOT EXISTS accounts_by_area ON accounts (area, created_at)',
  'CREATE INDEX IF NOT EXISTS accounts_by_moved_to ON accounts (moved_to)',
  'CREATE INDEX IF NOT EXISTS accounts_by_moved_key ON accounts (moved_key_hash)',
  `CREATE TABLE IF NOT EXISTS credit_entries (
     -- Doubles as protection against applying the same thing twice.
     reference text PRIMARY KEY,
     account_id text NOT NULL REFERENCES accounts (id),
     amount bigint NOT NULL,
     created_at bigint NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS uploads (
     id text PRIMARY KEY,
     account_id text NOT NULL REFERENCES accounts (id),
     ip text NOT NULL,
     area text NOT NULL,
     created_at bigint NOT NULL,
     -- When a video was last asked for with it.
     used_at bigint,
     deleted_at bigint
   )`,
  'CREATE INDEX IF NOT EXISTS uploads_by_account ON uploads (account_id, created_at)',
  'CREATE INDEX IF NOT EXISTS uploads_by_ip ON uploads (ip, created_at)',
  'CREATE INDEX IF NOT EXISTS uploads_by_area ON uploads (area, created_at)',
  `CREATE TABLE IF NOT EXISTS renders (
     id text PRIMARY KEY,
     account_id text NOT NULL REFERENCES accounts (id),
     upload_id text NOT NULL REFERENCES uploads (id),
     -- These three and the error are JSON.
     spec text NOT NULL,
     selection text NOT NULL,
     presets text,
     status text NOT NULL DEFAULT 'queued'
       CHECK (status IN ('queued', 'rendering', 'done', 'failed')),
     error text,
     credits bigint NOT NULL,
     -- Credits to give back if it fails, if that isn't what it cost.
     refundable bigint,
     attempts bigint NOT NULL DEFAULT 0,
     duration_seconds double precision,
     ip text NOT NULL,
     area text NOT NULL,
     idempotency_key text,
     request_hash text NOT NULL,
     created_at bigint NOT NULL,
     finished_at bigint,
     expires_at bigint,
     -- Which worker has it, and until when that one is taken to be alive.
     owner text,
     lease_until bigint,
     claimed_at bigint,
     -- The name of the video's file. Each claim has another one.
     video text,
     -- How much room the video takes, for as long as it is there.
     bytes bigint,
     UNIQUE (account_id, idempotency_key)
   )`,
  'CREATE INDEX IF NOT EXISTS renders_by_account ON renders (account_id, created_at)',
  'CREATE INDEX IF NOT EXISTS renders_by_status ON renders (status, created_at)',
  'CREATE INDEX IF NOT EXISTS renders_by_upload ON renders (upload_id)',
  'CREATE INDEX IF NOT EXISTS renders_by_ip ON renders (ip, created_at)',
  'CREATE INDEX IF NOT EXISTS renders_by_area ON renders (area, created_at)',
  `CREATE INDEX IF NOT EXISTS renders_stored ON renders (account_id, bytes)
     WHERE expires_at IS NOT NULL`,
  // Each time something was rendered, for the limits on that.
  `CREATE TABLE IF NOT EXISTS render_tries (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     render_id text NOT NULL REFERENCES renders (id),
     started_at bigint NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS render_tries_by_time ON render_tries (started_at)',
  'CREATE INDEX IF NOT EXISTS render_tries_by_render ON render_tries (render_id)',
  `CREATE TABLE IF NOT EXISTS purchases (
     payment text PRIMARY KEY,
     account_id text NOT NULL REFERENCES accounts (id),
     credits bigint NOT NULL,
     amount bigint NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS purchases_by_account ON purchases (account_id)',
  // Also ones of payments we don't know (yet).
  `CREATE TABLE IF NOT EXISTS refunds (
     id text PRIMARY KEY,
     payment text NOT NULL,
     amount bigint NOT NULL,
     failed boolean NOT NULL,
     heard_at bigint NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS refunds_by_payment ON refunds (payment)',
  `CREATE TABLE IF NOT EXISTS disputes (
     id text PRIMARY KEY,
     payment text NOT NULL,
     held boolean NOT NULL,
     -- When the provider says that this was so.
     said_at bigint NOT NULL,
     heard_at bigint NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS disputes_by_payment ON disputes (payment)',
  // Payment pages that may still be open.
  `CREATE TABLE IF NOT EXISTS checkouts (
     id text PRIMARY KEY,
     account_id text NOT NULL REFERENCES accounts (id),
     created_at bigint NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS checkouts_by_account ON checkouts (account_id)',
  `CREATE TABLE IF NOT EXISTS sessions (
     token_hash text PRIMARY KEY,
     account_id text REFERENCES accounts (id),
     expires_at bigint NOT NULL,
     signed_in_at bigint,
     -- What an answer to a sign-in that has been started has to match.
     challenge text,
     challenge_expires_at bigint
   )`,
  'CREATE INDEX IF NOT EXISTS sessions_by_account ON sessions (account_id)',
  'CREATE INDEX IF NOT EXISTS sessions_by_end ON sessions (expires_at)',
  `CREATE TABLE IF NOT EXISTS passkeys (
     id text PRIMARY KEY,
     account_id text NOT NULL REFERENCES accounts (id),
     -- In base64url.
     public_key text NOT NULL,
     counter bigint NOT NULL,
     transports text NOT NULL,
     created_at bigint NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS passkeys_by_account ON passkeys (account_id)',
  // Who someone is at Google, or at another provider.
  `CREATE TABLE IF NOT EXISTS identities (
     provider text NOT NULL,
     subject text NOT NULL,
     account_id text NOT NULL REFERENCES accounts (id),
     created_at bigint NOT NULL,
     PRIMARY KEY (provider, subject),
     UNIQUE (account_id, provider)
   )`,
  // How much was sent to everyone. Days are counted from 1970, in UTC.
  `CREATE TABLE IF NOT EXISTS sent (
     day bigint PRIMARY KEY,
     bytes bigint NOT NULL
   )`,
  // Requests of an address in its last minute, for limits that all copies share.
  `CREATE TABLE IF NOT EXISTS request_counts (
     name text PRIMARY KEY,
     minute bigint NOT NULL,
     requests bigint NOT NULL
   )`,
  // When a worker on another machine was last heard of.
  `CREATE TABLE IF NOT EXISTS workers (
     name text PRIMARY KEY,
     seen_at bigint NOT NULL
   )`,
  // See Store.lock.
  `CREATE TABLE IF NOT EXISTS locks (
     name text PRIMARY KEY,
     taken_at bigint NOT NULL
   )`,
  // How far the videos are that are being made.
  `CREATE TABLE IF NOT EXISTS progress (
     render_id text PRIMARY KEY REFERENCES renders (id),
     seconds double precision NOT NULL,
     said_at bigint NOT NULL,
     -- A small JPEG in base64.
     frame text
   )`,
  // Until when we take nothing new that is free.
  `CREATE TABLE IF NOT EXISTS pauses (
     name text PRIMARY KEY,
     until bigint NOT NULL
   )`,
  // Which database this is, for a bucket to know.
  `CREATE TABLE IF NOT EXISTS origins (
     name text PRIMARY KEY,
     value text NOT NULL
   )`,
  // Downloads by video, account and address, for limits that all copies share. Each is good until then.
  `CREATE TABLE IF NOT EXISTS download_counts (
     name text PRIMARY KEY,
     amount bigint NOT NULL,
     until bigint NOT NULL
   )`,
  // For the limit on songs that are fetched.
  'CREATE INDEX IF NOT EXISTS renders_by_claim ON renders (claimed_at)',
  // For the limit on what everybody together may upload.
  'CREATE INDEX IF NOT EXISTS uploads_by_time ON uploads (created_at)',
];
