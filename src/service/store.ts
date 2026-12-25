import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { PaymentEvent, Purchase } from '../payments/payments.ts';
import type { RenderSpec } from '../render/spec.ts';
import type { PresetSelection } from './selection.ts';

export interface Account {
  id: string;
  credits: number;
  /** Spent before their payment was returned. The next credits go toward these. */
  creditsOwed: number;
}

export interface Upload {
  id: string;
  accountId: string;
  createdAt: number;
}

export type RenderStatus = 'queued' | 'rendering' | 'done' | 'failed';

export interface Render {
  id: string;
  accountId: string;
  uploadId: string;
  spec: RenderSpec;
  selection: PresetSelection;
  /** Ids in the order shown. Null until the song's length is known. */
  presets: string[] | null;
  status: RenderStatus;
  error: { code: string; message: string } | null;
  credits: number;
  /** How often a worker has started on it. */
  attempts: number;
  durationSeconds: number | null;
  createdAt: number;
  finishedAt: number | null;
  /** When the video gets deleted. */
  expiresAt: number | null;
}

export interface NewRender
  extends Pick<
    Render,
    'id' | 'accountId' | 'uploadId' | 'spec' | 'selection' | 'credits' | 'createdAt'
  > {
  ip: string;
  idempotencyKey: string | null;
  /** Tells whether a request with the same key asks for the same thing. */
  requestHash: string;
}

export interface Session {
  /** Null for someone who is only just signing in. */
  accountId: string | null;
  expiresAt: number;
  /** When someone last proved whose account it is. Null if this session never asked for that. */
  signedInAt: number | null;
}

export interface Passkey {
  id: string;
  accountId: string;
  publicKey: Uint8Array<ArrayBuffer>;
  counter: number;
  transports: string[];
}

/** A way into an account. The id is the passkey's, or the provider's name. */
export interface SignInMethod {
  id: string;
  provider: string;
  createdAt: number;
}

export interface RenderFailure {
  code: string;
  message: string;
}

const BUSY_TIMEOUT_MS = 5000;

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

const ACCOUNT = 'SELECT id, credits, credits_owed AS creditsOwed FROM accounts';

/** Limits are counted by account and by address, see `limitsFor`. */
type Whose = { accountId: string } | { ip: string };
/** A condition, and its values. */
function whose(by: Whose): [string, ...string[]] {
  if ('accountId' in by) return ['account_id = ?', by.accountId];
  if (!by.ip.endsWith('/')) return ['ip = ?', by.ip];
  // Everything that starts with it. The next character after a slash is a zero.
  return ['ip >= ? AND ip < ?', by.ip, by.ip.replace(/\/$/, '0')];
}

type Row = Record<string, SQLInputValue>;

/** All SQL lives here. Calls are synchronous, so each method is atomic within the process. */
export class Store {
  readonly #db: DatabaseSync;

  /** The migrations are only passed in by tests. */
  constructor(path: string, migrations: readonly string[] = MIGRATIONS) {
    // Set before anything else: another process may be using the database.
    this.#db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
    try {
      this.#useWal();
      this.#db.exec('PRAGMA foreign_keys = ON');
      this.#migrate(migrations);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  /**
   * The file remembers this mode, so it is only switched once. SQLite doesn't wait
   * for others while switching, so two processes creating a database need the loop.
   * Where WAL doesn't work, SQLite may also just stay in the old mode without an error.
   */
  #useWal(): void {
    const deadline = Date.now() + BUSY_TIMEOUT_MS;
    while (this.#get('PRAGMA journal_mode')?.journal_mode !== 'wal') {
      let failure: unknown;
      try {
        if (this.#get('PRAGMA journal_mode = WAL')?.journal_mode === 'wal') return;
      } catch (error) {
        failure = error;
      }
      if (Date.now() > deadline) {
        throw failure ?? new Error('The database needs WAL, which does not work on this disk');
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }

  /** Reads the version under the write lock, so that each migration runs once. */
  #migrate(migrations: readonly string[]): void {
    this.transaction(() => {
      const version = Number(this.#get('PRAGMA user_version')?.user_version);
      if (version > migrations.length) {
        throw new Error(
          `The database is at version ${version}, and this code only knows ${migrations.length}. ` +
            'Run the newer code, or restore a backup from before the update',
        );
      }
      if (version === migrations.length) return;
      for (const sql of migrations.slice(version)) this.#db.exec(sql);
      this.#db.exec(`PRAGMA user_version = ${migrations.length}`);
    });
  }

  /** Can be nested: only the outermost one commits. */
  transaction<T>(work: () => T): T {
    if (this.#db.isTransaction) return work();
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      // On a full disk SQLite has already done that itself.
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #get(sql: string, ...values: SQLInputValue[]): Row | undefined {
    return this.#db.prepare(sql).get(...values) as Row | undefined;
  }

  #all(sql: string, ...values: SQLInputValue[]): Row[] {
    return this.#db.prepare(sql).all(...values) as Row[];
  }

  #run(sql: string, ...values: SQLInputValue[]): number {
    return Number(this.#db.prepare(sql).run(...values).changes);
  }

  #count(sql: string, ...values: SQLInputValue[]): number {
    return Number(this.#get(`SELECT count(*) AS n FROM ${sql}`, ...values)?.n);
  }

  // Accounts

  /** Without a key hash, it can only be used on the website. */
  createAccount(account: {
    id: string;
    keyHash: string | null;
    ip: string;
    createdAt: number;
  }): void {
    const { id, keyHash, ip, createdAt } = account;
    this.#run(
      'INSERT INTO accounts (id, key_hash, ip, created_at) VALUES (?, ?, ?, ?)',
      ...[id, keyHash ?? noKey(id), ip, createdAt],
    );
  }

  hasKey(id: string): boolean {
    return this.#count("accounts WHERE id = ? AND key_hash NOT LIKE '%:%'", id) > 0;
  }

  /** Null takes the key away. */
  setKey(id: string, keyHash: string | null): void {
    this.#run('UPDATE accounts SET key_hash = ? WHERE id = ?', keyHash ?? noKey(id), id);
  }

  accountsSince(ip: string, since: number): number {
    const [isTheirs, ...values] = whose({ ip });
    return this.#count(`accounts WHERE ${isTheirs} AND created_at > ?`, ...values, since);
  }

  accountByKeyHash(keyHash: string): Account | undefined {
    return this.#get(`${ACCOUNT} WHERE key_hash = ?`, keyHash) as Account | undefined;
  }

  account(id: string): Account | undefined {
    return this.#get(`${ACCOUNT} WHERE id = ?`, id) as Account | undefined;
  }

  /** Where the account went that had this key until it was moved. */
  movedByKeyHash(keyHash: string): string | undefined {
    const row = this.#get('SELECT moved_to FROM accounts WHERE moved_key_hash = ?', keyHash);
    return row ? String(row.moved_to) : undefined;
  }

  /** Limits look back one day, so nothing needs them after that. */
  forgetAddresses(createdBefore: number): void {
    for (const table of ['accounts', 'uploads', 'renders']) {
      this.#run(`UPDATE ${table} SET ip = '' WHERE ip != '' AND created_at < ?`, createdBefore);
    }
  }

  isClosed(id: string): boolean {
    return this.#count('accounts WHERE id = ? AND key_hash = ?', id, closedKey(id)) > 0;
  }

  /** The account that has everything of this one, usually itself. */
  currentAccount(id: string): string {
    return String(this.#get('SELECT moved_to FROM accounts WHERE id = ?', id)?.moved_to ?? id);
  }

  /**
   * Moves everything of an account without a sign-in to another one, and closes it. Credits it was
   * given for free stay behind, or making accounts would be a way to collect them. Those count as
   * spent first.
   */
  moveAccount(from: string, to: string, now: number): void {
    this.transaction(() => {
      const account = this.account(from);
      const isClosed = this.isClosed(from) || this.isClosed(to);
      if (!account || from === to || isClosed || this.signIns(from).length > 0) {
        throw new Error(`Account ${from} can't be moved`);
      }
      const bought = this.#all('SELECT payment, credits FROM purchases WHERE account_id = ?', from)
        .map((row) => Number(row.credits) - this.#returned(String(row.payment)))
        .reduce((sum, credits) => sum + credits, 0);
      const moved = Math.min(account.credits, bought);
      if (moved > 0) {
        this.addCredits(from, -moved, `move:${from}:out`, now);
        this.addCredits(to, moved, `move:${from}:in`, now);
      }
      // A refund that failed may still give these back.
      const owed = account.creditsOwed;
      if (owed > 0) {
        this.addCredits(from, owed, `move:${from}:owed-out`, now);
        this.#takeCredits(to, owed, `move:${from}:owed-in`, now);
      }
      // The same goes for credits in videos that can still fail.
      // What the account owed is part of them, and moved along as a debt.
      let refundable = bought + owed - moved;
      const unfinished = this.#all(
        `SELECT id, coalesce(refundable, credits) AS credits FROM renders
         WHERE account_id = ? AND status IN ('queued', 'rendering') AND credits > 0`,
        from,
      );
      for (const row of unfinished) {
        const credits = Math.min(Number(row.credits), Math.max(0, refundable));
        this.#run('UPDATE renders SET refundable = ? WHERE id = ?', credits, String(row.id));
        refundable -= credits;
      }
      this.#run(
        `UPDATE renders SET idempotency_key = NULL WHERE account_id = ? AND idempotency_key IN
           (SELECT idempotency_key FROM renders WHERE account_id = ?)`,
        ...[from, to],
      );
      for (const table of ['uploads', 'renders', 'purchases', 'checkouts']) {
        this.#run(`UPDATE ${table} SET account_id = ? WHERE account_id = ?`, to, from);
      }
      this.#run('DELETE FROM sessions WHERE account_id = ?', from);
      this.#run(
        'UPDATE accounts SET moved_key_hash = key_hash, key_hash = ? WHERE id = ?',
        ...[closedKey(from), from],
      );
      this.#run('UPDATE accounts SET moved_to = ? WHERE id = ? OR moved_to = ?', to, from, from);
    });
  }

  /** Makes the key and every sign-in useless and returns the files and payment pages that have to go. */
  closeAccount(
    id: string,
    now: number,
  ): { uploads: string[]; videos: string[]; checkouts: string[] } {
    return this.transaction(() => {
      this.#run('UPDATE accounts SET key_hash = ? WHERE id = ?', closedKey(id), id);
      this.#run('UPDATE accounts SET moved_key_hash = NULL WHERE moved_to = ?', id);
      this.#run('UPDATE renders SET idempotency_key = NULL WHERE account_id = ?', id);
      for (const table of ['sessions', 'passkeys', 'identities']) {
        this.#run(`DELETE FROM ${table} WHERE account_id = ?`, id);
      }
      const uploads = this.#all(
        'UPDATE uploads SET deleted_at = ? WHERE account_id = ? AND deleted_at IS NULL RETURNING id',
        ...[now, id],
      );
      const videos = this.#all(
        'UPDATE renders SET expires_at = NULL WHERE account_id = ? AND expires_at IS NOT NULL RETURNING id',
        id,
      );
      const checkouts = this.#all('DELETE FROM checkouts WHERE account_id = ? RETURNING id', id);
      const ids = (rows: Row[]) => rows.map((row) => String(row.id));
      return { uploads: ids(uploads), videos: ids(videos), checkouts: ids(checkouts) };
    });
  }

  /**
   * Adds or takes credits. Each reference counts once: applying it again does
   * nothing and returns false. Going below zero throws. Added ones first pay for
   * what is owed.
   */
  addCredits(accountId: string, amount: number, reference: string, now: number): boolean {
    return this.transaction(() => {
      const added = this.#run(
        'INSERT OR IGNORE INTO credit_entries (reference, account_id, amount, created_at) VALUES (?, ?, ?, ?)',
        ...[reference, accountId, amount, now],
      );
      if (added === 0) return false;
      if (amount < 0) {
        this.#run('UPDATE accounts SET credits = credits + ? WHERE id = ?', amount, accountId);
      } else {
        this.#run(
          `UPDATE accounts SET credits = credits + max(0, ? - credits_owed),
             credits_owed = max(0, credits_owed - ?) WHERE id = ?`,
          ...[amount, amount, accountId],
        );
      }
      return true;
    });
  }

  // Signing in. Tokens of sessions are only stored as a hash.

  addSession(tokenHash: string, { accountId, expiresAt, signedInAt }: Session): void {
    this.#run(
      'INSERT INTO sessions (token_hash, account_id, expires_at, signed_in_at) VALUES (?, ?, ?, ?)',
      ...[tokenHash, accountId, expiresAt, signedInAt],
    );
  }

  session(tokenHash: string, now: number): Session | undefined {
    return this.#get(
      `SELECT account_id AS accountId, expires_at AS expiresAt, signed_in_at AS signedInAt
       FROM sessions WHERE token_hash = ? AND expires_at > ?`,
      ...[tokenHash, now],
    ) as Session | undefined;
  }

  renewSession(tokenHash: string, expiresAt: number): void {
    this.#run('UPDATE sessions SET expires_at = ? WHERE token_hash = ?', expiresAt, tokenHash);
  }

  deleteSession(tokenHash: string): void {
    this.#run('DELETE FROM sessions WHERE token_hash = ?', tokenHash);
  }

  deleteSessions(accountId: string, { except = '' } = {}): void {
    this.#run('DELETE FROM sessions WHERE account_id = ? AND token_hash != ?', accountId, except);
  }

  forgetSessions(now: number): void {
    this.#run('DELETE FROM sessions WHERE expires_at <= ?', now);
  }

  setChallenge(tokenHash: string, challenge: string, expiresAt: number): void {
    this.#run(
      'UPDATE sessions SET challenge = ?, challenge_expires_at = ? WHERE token_hash = ?',
      ...[challenge, expiresAt, tokenHash],
    );
  }

  /** Works once for each challenge. One that isn't what the caller wants stays. */
  takeChallenge(
    tokenHash: string,
    now: number,
    isWanted: (challenge: string) => boolean,
  ): string | undefined {
    return this.transaction(() => {
      const row = this.#get(
        'SELECT challenge FROM sessions WHERE token_hash = ? AND challenge_expires_at > ?',
        ...[tokenHash, now],
      );
      const challenge = row?.challenge == null ? undefined : String(row.challenge);
      if (challenge === undefined || !isWanted(challenge)) return undefined;
      this.#run('UPDATE sessions SET challenge = NULL WHERE token_hash = ?', tokenHash);
      return challenge;
    });
  }

  signIns(accountId: string): SignInMethod[] {
    return this.#all(
      `SELECT id, 'passkey' AS provider, created_at AS createdAt FROM passkeys WHERE account_id = ?
       UNION ALL
       SELECT provider, provider, created_at FROM identities WHERE account_id = ?
       ORDER BY createdAt, id`,
      ...[accountId, accountId],
    ) as unknown as SignInMethod[];
  }

  removeSignIn(accountId: string, { provider, id }: Pick<SignInMethod, 'provider' | 'id'>): void {
    if (provider === 'passkey') {
      this.#run('DELETE FROM passkeys WHERE account_id = ? AND id = ?', accountId, id);
    } else {
      const sql = 'DELETE FROM identities WHERE account_id = ? AND provider = ?';
      this.#run(sql, accountId, provider);
    }
  }

  /** Returns false if the passkey is known already. */
  addPasskey({ id, accountId, publicKey, counter, transports }: Passkey, now: number): boolean {
    return (
      this.#run(
        `INSERT OR IGNORE INTO passkeys (id, account_id, public_key, counter, transports, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ...[id, accountId, publicKey, counter, JSON.stringify(transports), now],
      ) > 0
    );
  }

  passkey(id: string): Passkey | undefined {
    const row = this.#get('SELECT * FROM passkeys WHERE id = ?', id);
    return (
      row && {
        id,
        accountId: String(row.account_id),
        publicKey: new Uint8Array(row.public_key as Uint8Array),
        counter: Number(row.counter),
        transports: JSON.parse(String(row.transports)),
      }
    );
  }

  /** Returns false if the passkey is gone. */
  countPasskey(id: string, counter: number): boolean {
    return this.#run('UPDATE passkeys SET counter = ? WHERE id = ?', counter, id) > 0;
  }

  /** Whose account it is that someone signs in to with this provider. */
  identityOwner(provider: string, subject: string): string | undefined {
    const sql = 'SELECT account_id FROM identities WHERE provider = ? AND subject = ?';
    const row = this.#get(sql, provider, subject);
    return row && String(row.account_id);
  }

  addIdentity(provider: string, subject: string, accountId: string, now: number): void {
    this.#run(
      'INSERT INTO identities (provider, subject, account_id, created_at) VALUES (?, ?, ?, ?)',
      ...[provider, subject, accountId, now],
    );
  }

  // Purchases

  addPurchase({ accountId, credits, amount, reference, payment }: Purchase, now: number): boolean {
    return this.transaction(() => {
      if (!this.addCredits(accountId, credits, reference, now)) return false;
      this.#run(
        'INSERT INTO purchases (payment, account_id, credits, amount) VALUES (?, ?, ?, ?)',
        ...[payment, accountId, credits, amount],
      );
      // Messages come in any order, so it may have been refunded or disputed already.
      this.#takeCredits(accountId, this.#returned(payment), `returned:${payment}`, now);
      return true;
    });
  }

  /**
   * Remembers a refund or dispute, then takes or gives back the difference in credits. One of an
   * unknown payment waits for its purchase, until `forgetUnknownPayments`.
   */
  returnPayment(event: PaymentEvent & { type: 'refund' | 'dispute' }, now: number): boolean {
    return this.transaction(() => {
      const { payment } = event;
      const before = this.#returned(payment);
      if (event.type === 'refund') this.#saveRefund(event, now);
      else this.#saveDispute(event, now);
      const purchase = this.#get('SELECT account_id FROM purchases WHERE payment = ?', payment);
      if (!purchase) return false;
      const taken = this.#returned(payment) - before;
      return this.#takeCredits(String(purchase.account_id), taken, `payment:${event.id}`, now);
    });
  }

  #saveRefund(event: PaymentEvent & { type: 'refund' }, now: number): void {
    this.#run(
      `INSERT INTO refunds (id, payment, amount, failed, heard_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET failed = max(failed, excluded.failed)`,
      ...[event.refund, event.payment, event.amount, Number(event.failed), now],
    );
  }

  /** An older message changes nothing. In the same second, giving back comes after taking. */
  #saveDispute(event: PaymentEvent & { type: 'dispute' }, now: number): void {
    this.#run('UPDATE purchases SET disputed = 0 WHERE payment = ?', event.payment);
    this.#run(
      `INSERT INTO disputes (id, payment, held, at, heard_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET held = excluded.held, at = excluded.at
       WHERE excluded.at > at OR (excluded.at = at AND NOT excluded.held)`,
      ...[event.dispute, event.payment, Number(event.held), event.at, now],
    );
  }

  /**
   * How many credits of a purchase belong to money that was returned. Rounded up, or many small
   * refunds would leave credits behind.
   */
  #returned(payment: string): number {
    const row = this.#get(
      `SELECT CASE
         WHEN disputed OR EXISTS (SELECT 1 FROM disputes WHERE payment = purchases.payment AND held)
         THEN credits
         ELSE min(credits, max(refunded, (credits * (
           SELECT coalesce(sum(refunds.amount), 0) FROM refunds
           WHERE refunds.payment = purchases.payment AND NOT failed
         ) + amount - 1) / amount))
       END AS returned FROM purchases WHERE payment = ?`,
      payment,
    );
    return Number(row?.returned ?? 0);
  }

  /** Below zero, the account owes them. A negative number gives them back. */
  #takeCredits(accountId: string, taken: number, reference: string, now: number): boolean {
    if (taken <= 0) return taken < 0 && this.addCredits(accountId, -taken, reference, now);
    this.#run(
      'INSERT INTO credit_entries (reference, account_id, amount, created_at) VALUES (?, ?, ?, ?)',
      ...[reference, accountId, -taken, now],
    );
    this.#run(
      `UPDATE accounts SET credits = max(0, credits - ?),
         credits_owed = credits_owed + max(0, ? - credits) WHERE id = ?`,
      ...[taken, taken, accountId],
    );
    return true;
  }

  /** Most of these belong to other things that are sold with the same Stripe account. */
  forgetUnknownPayments(heardBefore: number): void {
    for (const table of ['refunds', 'disputes']) {
      this.#run(
        `DELETE FROM ${table} WHERE heard_at < ? AND payment NOT IN (SELECT payment FROM purchases)`,
        heardBefore,
      );
    }
  }

  addCheckout(id: string, accountId: string, now: number): void {
    this.#run(
      'INSERT INTO checkouts (id, account_id, created_at) VALUES (?, ?, ?)',
      ...[id, accountId, now],
    );
  }

  forgetCheckouts(createdBefore: number): void {
    this.#run('DELETE FROM checkouts WHERE created_at < ?', createdBefore);
  }

  // Uploads

  createUpload({ id, accountId, ip, createdAt }: Upload & { ip: string }): void {
    this.#run(
      'INSERT INTO uploads (id, account_id, ip, created_at) VALUES (?, ?, ?, ?)',
      ...[id, accountId, ip, createdAt],
    );
  }

  upload(id: string, accountId: string): Upload | undefined {
    const row = this.#get(
      'SELECT * FROM uploads WHERE id = ? AND account_id = ? AND deleted_at IS NULL',
      ...[id, accountId],
    );
    return row && { id, accountId, createdAt: Number(row.created_at) };
  }

  uploadsSince(by: Whose, since: number): number {
    const [isTheirs, ...values] = whose(by);
    return this.#count(`uploads WHERE ${isTheirs} AND created_at > ?`, ...values, since);
  }

  /**
   * Marks uploads as deleted that are past their time and that nothing in the queue still needs.
   * Their files have to go after this, so that no new render can take one of them.
   */
  deleteStaleUploads(created: { usedBefore: number; unusedBefore: number }, now: number): string[] {
    return this.#all(
      `UPDATE uploads SET deleted_at = ? WHERE deleted_at IS NULL AND (
         (created_at < ? AND NOT EXISTS (
           SELECT 1 FROM renders WHERE upload_id = uploads.id AND status IN ('queued', 'rendering')))
         OR (created_at < ? AND NOT EXISTS (SELECT 1 FROM renders WHERE upload_id = uploads.id)))
       RETURNING id`,
      ...[now, created.usedBefore, created.unusedBefore],
    ).map((row) => String(row.id));
  }

  /** Whether a stored file belongs to an upload or a video that hasn't been deleted. */
  isFileKnown(key: string): boolean {
    const [folder, name = ''] = key.split('/');
    if (folder === 'uploads') {
      return this.#count('uploads WHERE id = ? AND deleted_at IS NULL', name) > 0;
    }
    const id = name.replace(/\.mp4$/, '');
    return (
      this.#count("renders WHERE id = ? AND (status = 'rendering' OR expires_at IS NOT NULL)", id) >
      0
    );
  }

  /** The account that a stored video belongs to now. */
  ownerOf(key: string): string | undefined {
    const id = key.replace(/^videos\/(.*)\.mp4$/, '$1');
    const row = this.#get('SELECT account_id FROM renders WHERE id = ?', id);
    return row && String(row.account_id);
  }

  /** Returns the day's total with these. */
  addSent(day: number, bytes: number): number {
    const sql = `INSERT INTO sent (day, bytes) VALUES (?, ?)
      ON CONFLICT (day) DO UPDATE SET bytes = bytes + excluded.bytes RETURNING bytes`;
    return Number(this.#get(sql, day, bytes)?.bytes);
  }

  isUploadInUse(id: string): boolean {
    return this.#count("renders WHERE upload_id = ? AND status IN ('queued', 'rendering')", id) > 0;
  }

  markUploadDeleted(id: string, now: number): void {
    this.#run('UPDATE uploads SET deleted_at = ? WHERE id = ?', now, id);
  }

  // Renders

  createRender(render: NewRender): void {
    this.#run(
      `INSERT INTO renders
         (id, account_id, upload_id, spec, selection, credits, ip, idempotency_key, request_hash,
          created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ...[render.id, render.accountId, render.uploadId],
      ...[JSON.stringify(render.spec), JSON.stringify(render.selection), render.credits],
      ...[render.ip, render.idempotencyKey, render.requestHash, render.createdAt],
    );
  }

  render(id: string, accountId: string): Render | undefined {
    const row = this.#get('SELECT * FROM renders WHERE id = ? AND account_id = ?', id, accountId);
    return row && toRender(row);
  }

  /** The render that this worker is working on. */
  renderOf(id: string, owner: string): Render | undefined {
    const sql = "SELECT * FROM renders WHERE id = ? AND owner = ? AND status = 'rendering'";
    const row = this.#get(sql, id, owner);
    return row && toRender(row);
  }

  /** The hash is null for a render from before it was stored. */
  renderByIdempotencyKey(
    accountId: string,
    key: string,
  ): { render: Render; requestHash: string | null } | undefined {
    const row = this.#get(
      'SELECT * FROM renders WHERE account_id = ? AND idempotency_key = ?',
      ...[accountId, key],
    );
    const hash = row?.request_hash;
    return row && { render: toRender(row), requestHash: hash == null ? null : String(hash) };
  }

  renders(accountId: string, limit: number): Render[] {
    return this.#all(
      'SELECT * FROM renders WHERE account_id = ? ORDER BY created_at DESC, id LIMIT ?',
      ...[accountId, limit],
    ).map(toRender);
  }

  activeRenders(accountId: string): number {
    return this.#count(
      "renders WHERE account_id = ? AND status IN ('queued', 'rendering')",
      accountId,
    );
  }

  queuedRenders(): number {
    return this.#count("renders WHERE status = 'queued'");
  }

  /** How often something was rendered. A file that couldn't be read doesn't count. */
  triesSince(since: number): number {
    return this.#count('render_tries WHERE started_at >= ?', since);
  }

  /** Renders that are sure to need another try. */
  rendersBeforeTry(): number {
    return this.#count(
      `renders WHERE status = 'queued' OR (status = 'rendering'
         AND NOT EXISTS (SELECT 1 FROM render_tries WHERE render_id = renders.id))`,
    );
  }

  /** Not counting the ones that were our fault or that were canceled. */
  failedRendersSince(by: Whose, since: number): number {
    const [isTheirs, ...values] = whose(by);
    return this.#count(
      `renders WHERE ${isTheirs} AND status = 'failed' AND created_at > ?
         AND json_extract(error, '$.code') NOT IN ('internal', 'canceled', 'busy', 'no_room')`,
      ...[...values, since],
    );
  }

  /** Renders that failed because we had no room for the video. */
  rendersWithoutRoom(accountId: string, since: number): number {
    return this.#count(
      `renders WHERE account_id = ? AND status = 'failed' AND created_at > ?
         AND json_extract(error, '$.code') = 'no_room'`,
      ...[accountId, since],
    );
  }

  /**
   * The videos that are being made, once it is known how long they are. Not the ones whose worker is
   * gone, which nobody may ever go on with.
   */
  rendering(now: number): { id: string; owner: string; spec: RenderSpec; seconds: number }[] {
    return this.#all(
      `SELECT id, owner, spec, duration_seconds FROM renders
       WHERE status = 'rendering' AND duration_seconds IS NOT NULL AND lease_until >= ?`,
      now,
    ).map((row) => ({
      ...{ id: String(row.id), owner: String(row.owner) },
      spec: JSON.parse(String(row.spec)),
      seconds: Number(row.duration_seconds),
    }));
  }

  /** What is still to be made. The length is known once someone looked at the song. */
  unfinished(): { spec: RenderSpec; seconds: number | undefined }[] {
    return this.#all(
      "SELECT spec, duration_seconds FROM renders WHERE status IN ('queued', 'rendering')",
    ).map((row) => ({
      spec: JSON.parse(String(row.spec)),
      seconds: row.duration_seconds === null ? undefined : Number(row.duration_seconds),
    }));
  }

  /** How many renders are ahead of this one. */
  queuePosition({ credits, createdAt }: Render): number {
    return this.#count(
      `renders WHERE status = 'queued'
         AND ((credits > 0) > ? OR ((credits > 0) = ? AND created_at < ?))`,
      ...[Number(credits > 0), Number(credits > 0), createdAt],
    );
  }

  /** Failed ones are counted separately. */
  freeRendersSince(by: Whose, since: number): number {
    const [isTheirs, ...values] = whose(by);
    return this.#count(
      `renders WHERE ${isTheirs} AND credits = 0 AND status != 'failed' AND created_at > ?`,
      ...[...values, since],
    );
  }

  /**
   * Hands the next render to a worker, paid ones first. It belongs to that worker
   * until the lease runs out, and only the owner can change it.
   */
  claimRender(owner: string, leaseUntil: number): Render | undefined {
    // Looking first keeps an idle worker from taking the write lock all the time.
    if (this.queuedRenders() === 0) return undefined;
    const row = this.#get(
      `UPDATE renders SET status = 'rendering', attempts = attempts + 1, owner = ?, lease_until = ?
       WHERE id = (
         SELECT id FROM renders WHERE status = 'queued'
         ORDER BY credits > 0 DESC, created_at, id LIMIT 1
       ) RETURNING *`,
      ...[owner, leaseUntil],
    );
    return row && toRender(row);
  }

  /** Changes a render if the owner still has it, and returns whether it did. */
  #updateOwned(id: string, owner: string | null, set: string, ...values: SQLInputValue[]): boolean {
    const sql = `UPDATE renders SET ${set} WHERE id = ? AND owner IS ? AND status = 'rendering'`;
    return this.#run(sql, ...values, id, owner) > 0;
  }

  renewLease(id: string, owner: string, leaseUntil: number): boolean {
    return this.#updateOwned(id, owner, 'lease_until = ?', leaseUntil);
  }

  /** Called right before each time it is rendered. */
  startTry(
    id: string,
    owner: string,
    { presets, durationSeconds }: { presets: string[]; durationSeconds: number },
    now: number,
  ): boolean {
    return this.transaction(() => {
      const set = 'presets = ?, duration_seconds = ?';
      if (!this.#updateOwned(id, owner, set, JSON.stringify(presets), durationSeconds)) {
        return false;
      }
      this.#run('INSERT INTO render_tries (render_id, started_at) VALUES (?, ?)', id, now);
      return true;
    });
  }

  finishRender(
    id: string,
    owner: string,
    video: { now: number; expiresAt: number; bytes: number },
  ): boolean {
    const set = "status = 'done', finished_at = ?, expires_at = ?, bytes = ?";
    return this.#updateOwned(id, owner, set, video.now, video.expiresAt, video.bytes);
  }

  /** What the videos that are still there take, of everybody or of one account. */
  storedBytes(accountId?: string): number {
    const sql = 'SELECT coalesce(sum(bytes), 0) AS bytes FROM renders WHERE expires_at IS NOT NULL';
    const row = accountId ? this.#get(`${sql} AND account_id = ?`, accountId) : this.#get(sql);
    return Number(row?.bytes);
  }

  /** To the account that has it now. */
  #refundRender(id: string, now: number): void {
    const sql =
      'SELECT account_id, coalesce(refundable, credits) AS credits FROM renders WHERE id = ?';
    const row = this.#get(sql, id);
    if (!row || Number(row.credits) === 0) return;
    this.addCredits(String(row.account_id), Number(row.credits), `refund:${id}`, now);
  }

  /** Marks it failed and gives the credits back. */
  failRender(render: Render, owner: string | null, error: RenderFailure, now: number): boolean {
    return this.transaction(() => {
      const set = "status = 'failed', error = ?, finished_at = ?";
      if (!this.#updateOwned(render.id, owner, set, JSON.stringify(error), now)) return false;
      this.#refundRender(render.id, now);
      return true;
    });
  }

  /** Returns false if it isn't waiting anymore. */
  cancelRender(render: Render, now: number): boolean {
    return this.transaction(() => {
      const canceled = this.#run(
        `UPDATE renders SET status = 'failed', error = ?, finished_at = ?
         WHERE id = ? AND status = 'queued'`,
        ...[JSON.stringify({ code: 'canceled', message: 'You canceled this' }), now, render.id],
      );
      if (canceled === 0) return false;
      this.#refundRender(render.id, now);
      return true;
    });
  }

  /** Puts it back in the queue. An attempt that was only interrupted doesn't count. */
  requeueRender(
    id: string,
    owner: string | null,
    { countAttempt }: { countAttempt: boolean },
  ): boolean {
    const attempts = countAttempt ? 'attempts' : 'attempts - 1';
    return this.#updateOwned(id, owner, `status = 'queued', attempts = ${attempts}`);
  }

  /**
   * Puts renders whose worker is gone back in the queue, or fails them if they
   * have been tried often enough. Returns the ones it found.
   */
  releaseAbandoned(now: number, maxAttempts: number, error: RenderFailure): Render[] {
    // The version before leases doesn't set one, or an owner.
    const abandoned = () =>
      this.#all(
        `SELECT * FROM renders WHERE status = 'rendering' AND coalesce(lease_until, 0) < ?`,
        now,
      );
    if (abandoned().length === 0) return [];
    // Again under the lock, since another worker may be doing the same.
    return this.transaction(() =>
      abandoned().map((row) => {
        const render = toRender(row);
        const owner = row.owner === null ? null : String(row.owner);
        if (render.attempts >= maxAttempts) this.failRender(render, owner, error, now);
        else this.requeueRender(render.id, owner, { countAttempt: true });
        return render;
      }),
    );
  }

  /** Workers that are rendering something right now. */
  activeOwners(now: number): string[] {
    return this.#all(
      "SELECT owner FROM renders WHERE status = 'rendering' AND lease_until >= ?",
      now,
    ).map((row) => String(row.owner));
  }

  /** When the render that has waited longest was asked for. */
  oldestQueued(): number | null {
    const row = this.#get("SELECT min(created_at) AS at FROM renders WHERE status = 'queued'");
    return row?.at == null ? null : Number(row.at);
  }

  expiredRenders(now: number): string[] {
    return this.#all('SELECT id FROM renders WHERE expires_at <= ?', now).map((r) => String(r.id));
  }

  markVideoDeleted(id: string): void {
    this.#run('UPDATE renders SET expires_at = NULL WHERE id = ?', id);
  }
}

// Never the hash of a key, which has no colon.
const closedKey = (accountId: string) => `closed:${accountId}`;
const noKey = (accountId: string) => `none:${accountId}`;

function toRender(row: Row): Render {
  const json = (value: SQLInputValue | undefined) =>
    value === null || value === undefined ? null : JSON.parse(String(value));
  const number = (value: SQLInputValue | undefined) =>
    value === null || value === undefined ? null : Number(value);
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    uploadId: String(row.upload_id),
    spec: json(row.spec),
    selection: json(row.selection),
    presets: json(row.presets),
    status: row.status as RenderStatus,
    error: json(row.error),
    credits: Number(row.credits),
    attempts: Number(row.attempts),
    durationSeconds: number(row.duration_seconds),
    createdAt: Number(row.created_at),
    finishedAt: number(row.finished_at),
    expiresAt: number(row.expires_at),
  };
}
