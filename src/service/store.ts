import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { PaymentEvent, Purchase } from '../payments/payments.ts';
import type { RenderSpec } from '../render/spec.ts';
import type { Database, Queries, Row, Value } from './database.ts';
import { ServiceError } from './errors.ts';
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
  /**
   * What its file is called. Null until a worker has it. Each claim gets another name, so a worker that
   * lost the render can't replace the video of the next one.
   */
  video: string | null;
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

import type { Rendered } from './costs.ts';
import type { Finished, Progress, Unfinished } from './progress.ts';
import { goesFirst } from './tiers.ts';
/** A way into an account. The id is the passkey's, or the provider's name. */
export interface SignInMethod {
  id: string;
  provider: string;
  createdAt: number;
}

/** What a worker said, and when. */
type Reported = Progress & { saidAt: number };

export interface RenderFailure {
  code: string;
  message: string;
}

const ACCOUNT = 'SELECT id, credits, credits_owed AS "creditsOwed" FROM accounts';

/** A transaction in DSQL can change 3000 rows and 10 MiB, and a video with many presets has 30 KB. */
const ROWS_AT_ONCE = 200;

/**
 * What a transaction locks, see `Store.lock`. An account when it adds something to it, counts what
 * it has or depends on how to get into it. A network when it counts what came from there.
 */
export const lockOf = {
  account: (id: string) => `account ${id}`,
  network: (ip: string) => `network ${ip}`,
  /** Only a hash of who it is, since locks stay for a day. */
  identity: (provider: string, subjectHash: string) => `identity ${provider} ${subjectHash}`,
  payment: (id: string) => `payment ${id}`,
  /** What everybody may render, and how many wait. */
  renders: 'renders',
  /** How many songs everybody may send. */
  uploads: 'uploads',
};

/** Limits are counted by account and by address, see `limitsFor`. */
type Whose = { accountId: string } | { ip: string };
/** A condition, and its values. */
function whose(by: Whose): [string, ...string[]] {
  if ('accountId' in by) return ['account_id = ?', by.accountId];
  // One that ends in a slash stands for everything that starts with it.
  return [by.ip.endsWith('/') ? 'area = ?' : 'ip = ?', by.ip];
}

/** The network around a home, or nothing if only the home counts. */
const areaOf = (ip: string) => ip.slice(0, ip.indexOf('/') + 1);

const marks = (values: unknown[]) => values.map(() => '?').join(', ');

export interface CountsChange<T> {
  result: T;
  changed: { name: string; amount: number; until: number }[];
  /** What it adds to the day's total. */
  bytes: number;
}

/**
 * Queries are here and nowhere else. What reads something and then changes it because of that has to
 * be in a transaction, or something else may get in between.
 */
export class Store {
  readonly #database: Database;
  readonly #transaction = new AsyncLocalStorage<{ queries: Queries; isOver: boolean }>();

  constructor(database: Database) {
    this.#database = database;
  }

  close(): Promise<void> {
    return this.#database.close();
  }

  /**
   * Everything that is awaited in here belongs to it, also in other methods and classes. Can be
   * nested: only the outermost one commits. It may run several times, see `Database`, so files,
   * other servers and logs have to wait until after it.
   *
   * Two at once don't see each other. That is noticed if they change the same row, and one of them
   * runs again. If one only reads what the other changes, or both count something and add to it, they
   * have to `lock` the same name.
   */
  async transaction<T>(work: () => Promise<T>): Promise<T> {
    if (this.#transaction.getStore()) return work();
    return this.#database.transaction(async (queries) => {
      const transaction = { queries, isOver: false };
      try {
        return await this.#transaction.run(transaction, work);
      } finally {
        transaction.isOver = true;
      }
    });
  }

  /**
   * Of all transactions with the same name at the same time, one gets through and the others run
   * again. Reading a row with FOR UPDATE would only do in some databases, so this changes one.
   */
  async lock(names: string[], now: number): Promise<void> {
    if (!this.#transaction.getStore()) throw new Error('A lock needs a transaction');
    // In the same order everywhere, or two could wait for each other.
    for (const name of [...new Set(names)].sort()) {
      await this.#run(
        `INSERT INTO locks (name, taken_at) VALUES (?, ?)
         ON CONFLICT (name) DO UPDATE SET taken_at = excluded.taken_at`,
        ...[name, now],
      );
    }
  }

  async #query(sql: string, values: Value[]) {
    const transaction = this.#transaction.getStore();
    if (transaction?.isOver) throw new Error('This was not awaited in its transaction');
    // Postgres can't store it, so nothing of ours has it.
    if (values.some((value) => typeof value === 'string' && value.includes('\0'))) {
      throw new ServiceError('invalid_request', 'Text can not have a null character in it');
    }
    // Postgres numbers its values.
    let n = 0;
    const numbered = sql.replace(/\?/g, () => `$${++n}`);
    return (transaction?.queries ?? this.#database).query(numbered, values);
  }

  async #get(sql: string, ...values: Value[]): Promise<Row | undefined> {
    return (await this.#query(sql, values)).rows[0];
  }

  async #all(sql: string, ...values: Value[]): Promise<Row[]> {
    return (await this.#query(sql, values)).rows;
  }

  /** Returns how many rows it changed. */
  async #run(sql: string, ...values: Value[]): Promise<number> {
    return (await this.#query(sql, values)).changes;
  }

  async #count(sql: string, ...values: Value[]): Promise<number> {
    return Number((await this.#get(`SELECT count(*) AS n FROM ${sql}`, ...values))?.n);
  }

  /** Changes many rows, but not all at once, since DSQL has a limit. */
  async #inParts(change: string, key: string, where: string, ...values: Value[]): Promise<void> {
    const table = change.replace(/^(UPDATE|DELETE FROM) (\w+).*/, '$2');
    const sql = `${change} WHERE ${key} IN
      (SELECT ${key} FROM ${table} WHERE ${where} LIMIT ${ROWS_AT_ONCE})`;
    while ((await this.transaction(() => this.#run(sql, ...values))) === ROWS_AT_ONCE);
  }

  // Accounts

  /** Without a key hash, it can only be used on the website. */
  async createAccount(account: {
    id: string;
    keyHash: string | null;
    ip: string;
    createdAt: number;
  }): Promise<void> {
    const { id, keyHash, ip, createdAt } = account;
    await this.#run(
      'INSERT INTO accounts (id, key_hash, ip, area, created_at) VALUES (?, ?, ?, ?, ?)',
      ...[id, keyHash ?? noKey(id), ip, areaOf(ip), createdAt],
    );
  }

  async hasKey(id: string): Promise<boolean> {
    return (await this.#count("accounts WHERE id = ? AND key_hash NOT LIKE '%:%'", id)) > 0;
  }

  /** Null takes the key away. */
  async setKey(id: string, keyHash: string | null): Promise<void> {
    await this.#run('UPDATE accounts SET key_hash = ? WHERE id = ?', keyHash ?? noKey(id), id);
  }

  async accountsSince(ip: string, since: number): Promise<number> {
    const [isTheirs, ...values] = whose({ ip });
    return this.#count(`accounts WHERE ${isTheirs} AND created_at > ?`, ...values, since);
  }

  async accountByKeyHash(keyHash: string): Promise<Account | undefined> {
    return (await this.#get(`${ACCOUNT} WHERE key_hash = ?`, keyHash)) as Account | undefined;
  }

  async account(id: string): Promise<Account | undefined> {
    return (await this.#get(`${ACCOUNT} WHERE id = ?`, id)) as Account | undefined;
  }

  /** Where the account went that had this key until it was moved. */
  async movedByKeyHash(keyHash: string): Promise<string | undefined> {
    const row = await this.#get('SELECT moved_to FROM accounts WHERE moved_key_hash = ?', keyHash);
    return row ? String(row.moved_to) : undefined;
  }

  /** Limits look back one day, so nothing needs them after that. */
  async forgetAddresses(createdBefore: number): Promise<void> {
    for (const table of ['accounts', 'uploads', 'renders']) {
      const isOld = "ip != '' AND created_at < ?";
      await this.#inParts(`UPDATE ${table} SET ip = '', area = ''`, 'id', isOld, createdBefore);
    }
    // Some of these are named after an address.
    await this.#inParts('DELETE FROM locks', 'name', 'taken_at < ?', createdBefore);
  }

  /** One more request in this minute. Returns how many there are. */
  async countRequest(name: string, minute: number): Promise<number> {
    const sql = `INSERT INTO request_counts (name, minute, requests) VALUES (?, ?, 1)
      ON CONFLICT (name) DO UPDATE SET minute = excluded.minute,
        requests = CASE WHEN request_counts.minute = excluded.minute
          THEN request_counts.requests + 1 ELSE 1 END
      RETURNING requests`;
    return Number((await this.#get(sql, name, minute))?.requests);
  }

  async forgetRequests(minuteBefore: number): Promise<void> {
    await this.#inParts('DELETE FROM request_counts', 'name', 'minute < ?', minuteBefore);
  }

  async saveWorkerSeen(name: string, now: number): Promise<void> {
    await this.#run(
      `INSERT INTO workers (name, seen_at) VALUES (?, ?)
       ON CONFLICT (name) DO UPDATE SET seen_at = greatest(workers.seen_at, excluded.seen_at)`,
      ...[name, now],
    );
  }

  async workerSeenAt(name: string): Promise<number | null> {
    const row = await this.#get('SELECT seen_at FROM workers WHERE name = ?', name);
    return row ? Number(row.seen_at) : null;
  }

  /**
   * A random name of this database. Another one has another, and so has one that was restored from a backup, which
   * may not know the latest files.
   */
  async origin(): Promise<string> {
    await this.#run(
      "INSERT INTO origins (name, value) VALUES ('database', ?) ON CONFLICT (name) DO NOTHING",
      randomUUID(),
    );
    return String((await this.#get("SELECT value FROM origins WHERE name = 'database'"))?.value);
  }

  async savePause(until: number): Promise<void> {
    await this.#run(
      `INSERT INTO pauses (name, until) VALUES ('new', ?)
       ON CONFLICT (name) DO UPDATE SET until = excluded.until`,
      until,
    );
  }

  /** 0 if there never was a pause. */
  async pausedUntil(): Promise<number> {
    return Number((await this.#get("SELECT until FROM pauses WHERE name = 'new'"))?.until ?? 0);
  }

  async isClosed(id: string): Promise<boolean> {
    return (await this.#count('accounts WHERE id = ? AND key_hash = ?', id, closedKey(id))) > 0;
  }

  /** The account that has everything of this one, usually itself. */
  async currentAccount(id: string): Promise<string> {
    return String(
      (await this.#get('SELECT moved_to FROM accounts WHERE id = ?', id))?.moved_to ?? id,
    );
  }

  /**
   * Moves everything of an account without a sign-in to another one, and closes it. Credits it was
   * given for free stay behind, or making accounts would be a way to collect them. Those count as
   * spent first.
   */
  async moveAccount(from: string, to: string, now: number): Promise<void> {
    await this.transaction(async () => {
      await this.lock([lockOf.account(from), lockOf.account(to)], now);
      const account = await this.account(from);
      const isClosed = (await this.isClosed(from)) || (await this.isClosed(to));
      if (!account || from === to || isClosed || (await this.signIns(from)).length > 0) {
        throw new Error(`Account ${from} can't be moved`);
      }
      const sql = 'SELECT payment, credits FROM purchases WHERE account_id = ?';
      let bought = 0;
      for (const row of await this.#all(sql, from)) {
        bought += Number(row.credits) - (await this.#returned(String(row.payment)));
      }
      const moved = Math.min(account.credits, bought);
      if (moved > 0) {
        await this.addCredits(from, -moved, `move:${from}:out`, now);
        await this.addCredits(to, moved, `move:${from}:in`, now);
      }
      // A refund that failed may still give these back.
      const owed = account.creditsOwed;
      if (owed > 0) {
        await this.addCredits(from, owed, `move:${from}:owed-out`, now);
        await this.#takeCredits(to, owed, `move:${from}:owed-in`, now);
      }
      // The same goes for credits in videos that can still fail.
      // What the account owed is part of them, and moved along as a debt.
      let refundable = bought + owed - moved;
      const unfinished = await this.#all(
        `SELECT id, coalesce(refundable, credits) AS credits FROM renders
         WHERE account_id = ? AND status IN ('queued', 'rendering') AND credits > 0`,
        from,
      );
      for (const row of unfinished) {
        const credits = Math.min(Number(row.credits), Math.max(0, refundable));
        await this.#run('UPDATE renders SET refundable = ? WHERE id = ?', credits, String(row.id));
        refundable -= credits;
      }
      await this.#run(
        `UPDATE renders SET idempotency_key = NULL WHERE account_id = ? AND idempotency_key IN
           (SELECT idempotency_key FROM renders WHERE account_id = ?)`,
        ...[from, to],
      );
      for (const table of ['purchases', 'checkouts']) {
        await this.#run(`UPDATE ${table} SET account_id = ? WHERE account_id = ?`, to, from);
      }
      // What is in use goes first. If there is more, `finishClosing` moves the rest.
      const order = {
        uploads: 'deleted_at IS NULL DESC, created_at DESC',
        renders:
          "status IN ('queued', 'rendering') DESC, expires_at IS NOT NULL DESC, created_at DESC",
      };
      for (const [table, first] of Object.entries(order)) {
        await this.#run(
          `UPDATE ${table} SET account_id = ? WHERE id IN
             (SELECT id FROM ${table} WHERE account_id = ? ORDER BY ${first} LIMIT ${ROWS_AT_ONCE})`,
          ...[to, from],
        );
      }
      await this.#run('DELETE FROM sessions WHERE account_id = ?', from);
      await this.#run(
        'UPDATE accounts SET moved_key_hash = key_hash, key_hash = ? WHERE id = ?',
        ...[closedKey(from), from],
      );
      await this.#run(
        'UPDATE accounts SET moved_to = ? WHERE id = ? OR moved_to = ?',
        ...[to, from, from],
      );
    });
  }

  /** Does what was too much for one transaction when accounts with a long history were closed. */
  async finishClosing(): Promise<void> {
    const moved = 'account_id IN (SELECT id FROM accounts WHERE moved_to IS NOT NULL)';
    const target = '(SELECT moved_to FROM accounts WHERE accounts.id = account_id)';
    await this.#inParts(`UPDATE uploads SET account_id = ${target}`, 'id', moved);
    // The account may have used the same key since.
    const set = `SET account_id = ${target}, idempotency_key = NULL`;
    await this.#inParts(`UPDATE renders ${set}`, 'id', moved);
    const deleted = `idempotency_key IS NOT NULL AND account_id IN (${DELETED_ACCOUNTS})`;
    await this.#inParts('UPDATE renders SET idempotency_key = NULL', 'id', deleted);
  }

  /**
   * Makes the key and every sign-in useless and returns the files and payment pages that have to go.
   * If there are very many videos, `expiredRenders` has the rest.
   */
  async closeAccount(
    id: string,
    now: number,
  ): Promise<{ uploads: string[]; videos: string[]; checkouts: string[] }> {
    return this.transaction(async () => {
      await this.#run('UPDATE accounts SET key_hash = ? WHERE id = ?', closedKey(id), id);
      await this.#run('UPDATE accounts SET moved_key_hash = NULL WHERE moved_to = ?', id);
      await this.#run(
        `UPDATE renders SET idempotency_key = NULL WHERE id IN (SELECT id FROM renders
           WHERE account_id = ? AND idempotency_key IS NOT NULL LIMIT ${ROWS_AT_ONCE})`,
        id,
      );
      for (const table of ['sessions', 'passkeys', 'identities']) {
        await this.#run(`DELETE FROM ${table} WHERE account_id = ?`, id);
      }
      const uploads = await this.#all(
        'UPDATE uploads SET deleted_at = ? WHERE account_id = ? AND deleted_at IS NULL RETURNING id',
        ...[now, id],
      );
      const videos = await this.#all(
        `UPDATE renders SET expires_at = NULL WHERE id IN (SELECT id FROM renders
           WHERE account_id = ? AND expires_at IS NOT NULL LIMIT ${ROWS_AT_ONCE}) RETURNING video AS id`,
        id,
      );
      const checkouts = await this.#all(
        'DELETE FROM checkouts WHERE account_id = ? RETURNING id',
        id,
      );
      const ids = (rows: Row[]) => rows.map((row) => String(row.id));
      return { uploads: ids(uploads), videos: ids(videos), checkouts: ids(checkouts) };
    });
  }

  /**
   * Adds or takes credits. Each reference counts once: applying it again does
   * nothing and returns false. Going below zero throws. Added ones first pay for
   * what is owed.
   */
  async addCredits(
    accountId: string,
    amount: number,
    reference: string,
    now: number,
  ): Promise<boolean> {
    return this.transaction(async () => {
      const added = await this.#run(
        `INSERT INTO credit_entries (reference, account_id, amount, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
        ...[reference, accountId, amount, now],
      );
      if (added === 0) return false;
      if (amount < 0) {
        await this.#run(
          'UPDATE accounts SET credits = credits + ? WHERE id = ?',
          amount,
          accountId,
        );
      } else {
        await this.#run(
          `UPDATE accounts SET credits = credits + greatest(0, ? - credits_owed),
             credits_owed = greatest(0, credits_owed - ?) WHERE id = ?`,
          ...[amount, amount, accountId],
        );
      }
      return true;
    });
  }

  // Signing in. Tokens of sessions are only stored as a hash.

  async addSession(
    tokenHash: string,
    { accountId, expiresAt, signedInAt }: Session,
  ): Promise<void> {
    await this.#run(
      'INSERT INTO sessions (token_hash, account_id, expires_at, signed_in_at) VALUES (?, ?, ?, ?)',
      ...[tokenHash, accountId, expiresAt, signedInAt],
    );
  }

  async session(tokenHash: string, now: number): Promise<Session | undefined> {
    return (await this.#get(
      `SELECT account_id AS "accountId", expires_at AS "expiresAt", signed_in_at AS "signedInAt"
       FROM sessions WHERE token_hash = ? AND expires_at > ?`,
      ...[tokenHash, now],
    )) as Session | undefined;
  }

  async renewSession(tokenHash: string, expiresAt: number): Promise<void> {
    await this.#run(
      'UPDATE sessions SET expires_at = ? WHERE token_hash = ?',
      expiresAt,
      tokenHash,
    );
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.#run('DELETE FROM sessions WHERE token_hash = ?', tokenHash);
  }

  async deleteSessions(accountId: string, { except = '' } = {}): Promise<void> {
    await this.#run(
      'DELETE FROM sessions WHERE account_id = ? AND token_hash != ?',
      accountId,
      except,
    );
  }

  async forgetSessions(now: number): Promise<void> {
    await this.#inParts('DELETE FROM sessions', 'token_hash', 'expires_at <= ?', now);
  }

  async setChallenge(tokenHash: string, challenge: string, expiresAt: number): Promise<void> {
    await this.#run(
      'UPDATE sessions SET challenge = ?, challenge_expires_at = ? WHERE token_hash = ?',
      ...[challenge, expiresAt, tokenHash],
    );
  }

  /** Works once for each challenge. One that isn't what the caller wants stays. */
  async takeChallenge(
    tokenHash: string,
    now: number,
    isWanted: (challenge: string) => boolean,
  ): Promise<string | undefined> {
    return this.transaction(async () => {
      const row = await this.#get(
        'SELECT challenge FROM sessions WHERE token_hash = ? AND challenge_expires_at > ?',
        ...[tokenHash, now],
      );
      const challenge = row?.challenge == null ? undefined : String(row.challenge);
      if (challenge === undefined || !isWanted(challenge)) return undefined;
      await this.#run('UPDATE sessions SET challenge = NULL WHERE token_hash = ?', tokenHash);
      return challenge;
    });
  }

  async signIns(accountId: string): Promise<SignInMethod[]> {
    return (await this.#all(
      `SELECT id, 'passkey' AS provider, created_at AS "createdAt" FROM passkeys WHERE account_id = ?
       UNION ALL
       SELECT provider, provider, created_at FROM identities WHERE account_id = ?
       ORDER BY "createdAt", id`,
      ...[accountId, accountId],
    )) as unknown as SignInMethod[];
  }

  async removeSignIn(
    accountId: string,
    { provider, id }: Pick<SignInMethod, 'provider' | 'id'>,
  ): Promise<void> {
    if (provider === 'passkey') {
      await this.#run('DELETE FROM passkeys WHERE account_id = ? AND id = ?', accountId, id);
    } else {
      const sql = 'DELETE FROM identities WHERE account_id = ? AND provider = ?';
      await this.#run(sql, accountId, provider);
    }
  }

  /** Returns false if the passkey is known already. */
  async addPasskey(
    { id, accountId, publicKey, counter, transports }: Passkey,
    now: number,
  ): Promise<boolean> {
    return (
      (await this.#run(
        `INSERT INTO passkeys (id, account_id, public_key, counter, transports, created_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        ...[
          id,
          accountId,
          Buffer.from(publicKey).toString('base64url'),
          counter,
          JSON.stringify(transports),
          now,
        ],
      )) > 0
    );
  }

  async passkey(id: string): Promise<Passkey | undefined> {
    const row = await this.#get('SELECT * FROM passkeys WHERE id = ?', id);
    return (
      row && {
        id,
        accountId: String(row.account_id),
        publicKey: new Uint8Array(Buffer.from(String(row.public_key), 'base64url')),
        counter: Number(row.counter),
        transports: JSON.parse(String(row.transports)),
      }
    );
  }

  /** Returns false if the passkey is gone. */
  async countPasskey(id: string, counter: number): Promise<boolean> {
    return (await this.#run('UPDATE passkeys SET counter = ? WHERE id = ?', counter, id)) > 0;
  }

  /** Whose account it is that someone signs in to with this provider. */
  async identityOwner(provider: string, subject: string): Promise<string | undefined> {
    const sql = 'SELECT account_id FROM identities WHERE provider = ? AND subject = ?';
    const row = await this.#get(sql, provider, subject);
    return row && String(row.account_id);
  }

  async addIdentity(
    provider: string,
    subject: string,
    accountId: string,
    now: number,
  ): Promise<void> {
    await this.#run(
      'INSERT INTO identities (provider, subject, account_id, created_at) VALUES (?, ?, ?, ?)',
      ...[provider, subject, accountId, now],
    );
  }

  // Purchases

  async addPurchase(
    { accountId, credits, amount, reference, payment }: Purchase,
    now: number,
  ): Promise<boolean> {
    return this.transaction(async () => {
      await this.lock([lockOf.payment(payment)], now);
      if (!(await this.addCredits(accountId, credits, reference, now))) return false;
      await this.#run(
        'INSERT INTO purchases (payment, account_id, credits, amount) VALUES (?, ?, ?, ?)',
        ...[payment, accountId, credits, amount],
      );
      // Messages come in any order, so it may have been refunded or disputed already. Changing
      // those keeps `forgetUnknownPayments` from deleting them at the same time.
      for (const table of ['refunds', 'disputes']) {
        await this.#run(`UPDATE ${table} SET heard_at = ? WHERE payment = ?`, now, payment);
      }
      await this.#takeCredits(accountId, await this.#returned(payment), `returned:${payment}`, now);
      return true;
    });
  }

  /**
   * Remembers a refund or dispute, then takes or gives back the difference in credits. One of an
   * unknown payment waits for its purchase, until `forgetUnknownPayments`.
   */
  async returnPayment(
    event: PaymentEvent & { type: 'refund' | 'dispute' },
    now: number,
  ): Promise<boolean> {
    return this.transaction(async () => {
      const { payment } = event;
      await this.lock([lockOf.payment(payment)], now);
      const before = await this.#returned(payment);
      if (event.type === 'refund') await this.#saveRefund(event, now);
      else await this.#saveDispute(event, now);
      const purchase = await this.#get(
        'SELECT account_id FROM purchases WHERE payment = ?',
        payment,
      );
      if (!purchase) return false;
      const taken = (await this.#returned(payment)) - before;
      return this.#takeCredits(String(purchase.account_id), taken, `payment:${event.id}`, now);
    });
  }

  async #saveRefund(event: PaymentEvent & { type: 'refund' }, now: number): Promise<void> {
    await this.#run(
      `INSERT INTO refunds (id, payment, amount, failed, heard_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET failed = refunds.failed OR excluded.failed`,
      ...[event.refund, event.payment, event.amount, event.failed, now],
    );
  }

  /** An older message changes nothing. In the same second, giving back comes after taking. */
  async #saveDispute(event: PaymentEvent & { type: 'dispute' }, now: number): Promise<void> {
    await this.#run(
      `INSERT INTO disputes (id, payment, held, said_at, heard_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET held = excluded.held, said_at = excluded.said_at
       WHERE excluded.said_at > disputes.said_at
         OR (excluded.said_at = disputes.said_at AND NOT excluded.held)`,
      ...[event.dispute, event.payment, event.held, event.at, now],
    );
  }

  /**
   * How many credits of a purchase belong to money that was returned. Rounded up, or many small
   * refunds would leave credits behind.
   */
  async #returned(payment: string): Promise<number> {
    const row = await this.#get(
      `SELECT CASE
         WHEN EXISTS (SELECT 1 FROM disputes WHERE payment = purchases.payment AND held)
         THEN credits
         ELSE least(credits, (credits * (
           SELECT coalesce(sum(refunds.amount), 0)::bigint FROM refunds
           WHERE refunds.payment = purchases.payment AND NOT failed
         ) + amount - 1) / amount)
       END AS returned FROM purchases WHERE payment = ?`,
      payment,
    );
    return Number(row?.returned ?? 0);
  }

  /** Below zero, the account owes them. A negative number gives them back. */
  async #takeCredits(
    accountId: string,
    taken: number,
    reference: string,
    now: number,
  ): Promise<boolean> {
    if (taken <= 0) return taken < 0 && (await this.addCredits(accountId, -taken, reference, now));
    await this.#run(
      'INSERT INTO credit_entries (reference, account_id, amount, created_at) VALUES (?, ?, ?, ?)',
      ...[reference, accountId, -taken, now],
    );
    await this.#run(
      `UPDATE accounts SET credits = greatest(0, credits - ?),
         credits_owed = credits_owed + greatest(0, ? - credits) WHERE id = ?`,
      ...[taken, taken, accountId],
    );
    return true;
  }

  /** Most of these belong to other things that are sold with the same Stripe account. */
  async forgetUnknownPayments(heardBefore: number): Promise<void> {
    for (const table of ['refunds', 'disputes']) {
      const isUnknown = 'heard_at < ? AND payment NOT IN (SELECT payment FROM purchases)';
      await this.#inParts(`DELETE FROM ${table}`, 'id', isUnknown, heardBefore);
    }
  }

  async addCheckout(id: string, accountId: string, now: number): Promise<void> {
    await this.#run(
      'INSERT INTO checkouts (id, account_id, created_at) VALUES (?, ?, ?)',
      ...[id, accountId, now],
    );
  }

  async forgetCheckouts(createdBefore: number): Promise<void> {
    await this.#inParts('DELETE FROM checkouts', 'id', 'created_at < ?', createdBefore);
  }

  // Uploads

  async createUpload({ id, accountId, ip, createdAt }: Upload & { ip: string }): Promise<void> {
    await this.#run(
      'INSERT INTO uploads (id, account_id, ip, area, created_at) VALUES (?, ?, ?, ?, ?)',
      ...[id, accountId, ip, areaOf(ip), createdAt],
    );
  }

  async upload(id: string, accountId: string): Promise<Upload | undefined> {
    const row = await this.#get(
      'SELECT * FROM uploads WHERE id = ? AND account_id = ? AND deleted_at IS NULL',
      ...[id, accountId],
    );
    return row && { id, accountId, createdAt: Number(row.created_at) };
  }

  /** Of everybody. */
  async allUploadsSince(since: number): Promise<number> {
    return this.#count('uploads WHERE created_at > ?', since);
  }

  async uploadsSince(by: Whose, since: number): Promise<number> {
    const [isTheirs, ...values] = whose(by);
    return this.#count(`uploads WHERE ${isTheirs} AND created_at > ?`, ...values, since);
  }

  /**
   * Marks uploads as deleted that are past their time and that nothing in the queue still needs.
   * Their files have to go after this, so that no new render can take one of them. If there are very
   * many, the rest waits for the next time.
   */
  async deleteStaleUploads(
    created: { usedBefore: number; unusedBefore: number },
    now: number,
  ): Promise<string[]> {
    const sql = `UPDATE uploads SET deleted_at = ? WHERE id IN (
         SELECT id FROM uploads WHERE deleted_at IS NULL AND (
           (created_at < ? AND NOT EXISTS (
             SELECT 1 FROM renders WHERE upload_id = uploads.id AND status IN ('queued', 'rendering')))
           OR (created_at < ? AND NOT EXISTS (SELECT 1 FROM renders WHERE upload_id = uploads.id)))
         LIMIT ${ROWS_AT_ONCE}
       ) RETURNING id`;
    const values = [now, created.usedBefore, created.unusedBefore];
    const rows = await this.transaction(() => this.#all(sql, ...values));
    return rows.map((row) => String(row.id));
  }

  /** Whether a stored file belongs to an upload or a video that hasn't been deleted. */
  async isFileKnown(key: string): Promise<boolean> {
    return (await this.knownFiles([key])).has(key);
  }

  /** Those of these files that are known. For up to 1000 at a time, with one question for each folder. */
  async knownFiles(keys: string[]): Promise<Set<string>> {
    const known = new Set<string>();
    const uploads = keys.filter((key) => key.startsWith('uploads/')).map((key) => key.slice(8));
    if (uploads.length > 0) {
      const sql = `SELECT id FROM uploads WHERE id IN (${marks(uploads)}) AND deleted_at IS NULL`;
      for (const { id } of await this.#all(sql, ...uploads)) known.add(`uploads/${id}`);
    }
    const videos = keys
      .filter((key) => key.startsWith('videos/'))
      .map((key) => key.replace(/^videos\/(.*?)(\.mp4)?$/, '$1'));
    if (videos.length > 0) {
      const sql = `SELECT video FROM renders WHERE id IN (${marks(videos)})
        AND (status = 'rendering' OR expires_at IS NOT NULL)`;
      for (const { video } of await this.#all(sql, ...videos.map(renderOfVideo))) {
        known.add(`videos/${video}.mp4`);
      }
    }
    return new Set(keys.filter((key) => known.has(key)));
  }

  /** The account that a stored video belongs to now. */
  async ownerOf(key: string): Promise<string | undefined> {
    const video = key.replace(/^videos\/(.*)\.mp4$/, '$1');
    const sql = 'SELECT account_id FROM renders WHERE id = ? AND video = ?';
    const row = await this.#get(sql, renderOfVideo(video), video);
    return row && String(row.account_id);
  }

  /** All videos from the song of this one, for a complaint about it. By its id, or by the name of its file. */
  async rendersOfSameSong(name: string): Promise<Render[]> {
    const sql = `SELECT * FROM renders WHERE upload_id = (SELECT upload_id FROM renders WHERE id = ?)
       ORDER BY created_at, id`;
    return (await this.#all(sql, renderOfVideo(name))).map(toRender);
  }

  /** See `SharedCounts`. Two at the same time happen one after the other. */
  async changeDownloads<T>(
    { names, day, now }: { names: string[]; day: number; now: number },
    decide: (counts: Map<string, number>, sent: number) => CountsChange<T>,
  ): Promise<T> {
    return this.transaction(async () => {
      await this.lock(['downloads'], now);
      const places = names.map(() => '?').join(', ');
      const rows = await this.#all(
        `SELECT name, amount FROM download_counts WHERE until > ? AND name IN (${places})`,
        ...[now, ...names],
      );
      const sent = Number(
        (await this.#get('SELECT bytes FROM sent WHERE day = ?', day))?.bytes ?? 0,
      );
      const known = new Map(rows.map((row) => [String(row.name), Number(row.amount)]));
      const { result, changed, bytes } = decide(known, sent);
      if (changed.length > 0) {
        await this.#run(
          `INSERT INTO download_counts (name, amount, until)
           VALUES ${changed.map(() => '(?, ?, ?)').join(', ')}
           ON CONFLICT (name) DO UPDATE SET amount = excluded.amount, until = excluded.until`,
          ...changed.flatMap(({ name, amount, until }) => [name, amount, until]),
        );
      }
      if (bytes > 0) await this.addSent(day, bytes);
      return result;
    });
  }

  async forgetDownloads(now: number): Promise<void> {
    await this.#inParts('DELETE FROM download_counts', 'name', 'until <= ?', now);
  }

  /** Returns the day's total with these. */
  async addSent(day: number, bytes: number): Promise<number> {
    const sql = `INSERT INTO sent (day, bytes) VALUES (?, ?)
      ON CONFLICT (day) DO UPDATE SET bytes = sent.bytes + excluded.bytes RETURNING bytes`;
    return Number((await this.#get(sql, day, bytes))?.bytes);
  }

  /**
   * Called for each new render, since this and deleting the upload change the same row. Returns false
   * if there is no such upload anymore.
   */
  async useUpload(id: string, accountId: string, now: number): Promise<boolean> {
    const isTheirs = 'id = ? AND account_id = ? AND deleted_at IS NULL';
    return (
      (await this.#run(`UPDATE uploads SET used_at = ? WHERE ${isTheirs}`, now, id, accountId)) > 0
    );
  }

  async isUploadInUse(id: string): Promise<boolean> {
    return (
      (await this.#count("renders WHERE upload_id = ? AND status IN ('queued', 'rendering')", id)) >
      0
    );
  }

  async markUploadDeleted(id: string, now: number): Promise<void> {
    await this.#run('UPDATE uploads SET deleted_at = ? WHERE id = ?', now, id);
  }

  // Renders

  async createRender(render: NewRender): Promise<void> {
    await this.#run(
      `INSERT INTO renders
         (id, account_id, upload_id, spec, selection, credits, ip, area, idempotency_key,
          request_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ...[render.id, render.accountId, render.uploadId],
      ...[JSON.stringify(render.spec), JSON.stringify(render.selection), render.credits],
      ...[
        render.ip,
        areaOf(render.ip),
        render.idempotencyKey,
        render.requestHash,
        render.createdAt,
      ],
    );
  }

  async render(id: string, accountId: string): Promise<Render | undefined> {
    const row = await this.#get(
      'SELECT * FROM renders WHERE id = ? AND account_id = ?',
      id,
      accountId,
    );
    return row && toRender(row);
  }

  /** The render that this worker is working on. */
  async renderOf(id: string, owner: string): Promise<Render | undefined> {
    const sql = "SELECT * FROM renders WHERE id = ? AND owner = ? AND status = 'rendering'";
    const row = await this.#get(sql, id, owner);
    return row && toRender(row);
  }

  async renderByIdempotencyKey(
    accountId: string,
    key: string,
  ): Promise<{ render: Render; requestHash: string } | undefined> {
    const row = await this.#get(
      'SELECT * FROM renders WHERE account_id = ? AND idempotency_key = ?',
      ...[accountId, key],
    );
    return row && { render: toRender(row), requestHash: String(row.request_hash) };
  }

  async renders(accountId: string, limit: number): Promise<Render[]> {
    return (
      await this.#all(
        'SELECT * FROM renders WHERE account_id = ? ORDER BY created_at DESC, id LIMIT ?',
        ...[accountId, limit],
      )
    ).map(toRender);
  }

  async unfinishedRenders(accountId: string): Promise<Render[]> {
    const sql = "SELECT * FROM renders WHERE account_id = ? AND status IN ('queued', 'rendering')";
    return (await this.#all(sql, accountId)).map(toRender);
  }

  /** Not if its worker is gone. Nobody may ever go on with it then. */
  async isBeingRendered({ id }: Render, now: number): Promise<boolean> {
    return (
      (await this.#count(
        "renders WHERE id = ? AND status = 'rendering' AND lease_until >= ?",
        id,
        now,
      )) > 0
    );
  }

  async activeRenders(accountId: string): Promise<number> {
    return this.#count(
      "renders WHERE account_id = ? AND status IN ('queued', 'rendering')",
      accountId,
    );
  }

  async queuedRenders(): Promise<number> {
    return this.#count("renders WHERE status = 'queued'");
  }

  /** How often something was rendered. A file that couldn't be read doesn't count. */
  async triesSince(since: number): Promise<number> {
    return this.#count('render_tries WHERE started_at >= ?', since);
  }

  /** How many videos in 4K were begun, each once, and those that still wait for that. */
  async videosIn4kSince(since: number): Promise<number> {
    return this.#count(
      `renders WHERE spec::jsonb ->> 'quality' = '4k' AND (status = 'queued' OR
         (status = 'rendering' AND NOT EXISTS (SELECT 1 FROM render_tries WHERE render_id = renders.id))
         OR EXISTS (SELECT 1 FROM render_tries WHERE render_id = renders.id AND started_at >= ?))`,
      since,
    );
  }

  /** How many songs a worker has fetched. One that was put back counts again once a worker has it. */
  async songsSince(since: number): Promise<number> {
    return this.#count("renders WHERE claimed_at >= ? AND status <> 'queued'", since);
  }

  /** Renders that are sure to need another try. */
  async rendersBeforeTry(): Promise<number> {
    return this.#count(
      `renders WHERE status = 'queued' OR (status = 'rendering'
         AND NOT EXISTS (SELECT 1 FROM render_tries WHERE render_id = renders.id))`,
    );
  }

  /** Not counting the ones that were our fault or that were canceled. */
  async failedRendersSince(by: Whose, since: number): Promise<number> {
    const [isTheirs, ...values] = whose(by);
    return this.#count(
      `renders WHERE ${isTheirs} AND status = 'failed' AND created_at > ?
         AND error::jsonb ->> 'code' NOT IN ('internal', 'canceled', 'busy', 'no_room')`,
      ...[...values, since],
    );
  }

  /** Whether a song of this account took too long to decode since then. */
  async hasSlowSong(accountId: string, since: number): Promise<boolean> {
    const isSlow = "status = 'failed' AND error::jsonb ->> 'code' = 'slow_audio'";
    const isTheirs = 'account_id = ? AND finished_at > ?';
    return (await this.#count(`renders WHERE ${isTheirs} AND ${isSlow}`, accountId, since)) > 0;
  }

  /** Renders that failed because we had no room for the video. */
  async rendersWithoutRoom(accountId: string, since: number): Promise<number> {
    return this.#count(
      `renders WHERE account_id = ? AND status = 'failed' AND created_at > ?
         AND error::jsonb ->> 'code' = 'no_room'`,
      ...[accountId, since],
    );
  }

  /**
   * The videos that are being made, once it is known how long they are. Not the ones whose worker is
   * gone, which nobody may ever go on with.
   */
  async rendering(
    now: number,
  ): Promise<{ id: string; owner: string; video: string; spec: RenderSpec; seconds: number }[]> {
    return (
      await this.#all(
        `SELECT id, owner, video, spec, duration_seconds FROM renders
       WHERE status = 'rendering' AND duration_seconds IS NOT NULL AND lease_until >= ?`,
        now,
      )
    ).map((row) => ({
      ...{ id: String(row.id), owner: String(row.owner), video: String(row.video) },
      spec: JSON.parse(String(row.spec)),
      seconds: Number(row.duration_seconds),
    }));
  }

  /** What is still to be made. The length is known once someone looked at the song. */
  async unfinished(): Promise<{ spec: RenderSpec; seconds: number | undefined }[]> {
    return (
      await this.#all(
        "SELECT spec, duration_seconds FROM renders WHERE status IN ('queued', 'rendering')",
      )
    ).map((row) => ({
      spec: JSON.parse(String(row.spec)),
      seconds: row.duration_seconds === null ? undefined : Number(row.duration_seconds),
    }));
  }

  /** How many renders are ahead of this one. */
  async queuePosition(render: Render): Promise<number> {
    return this.#count(
      `renders WHERE status = 'queued'
         AND (${GOES_FIRST} > ? OR (${GOES_FIRST} = ? AND created_at < ?))`,
      ...[goesFirst(render), goesFirst(render), render.createdAt],
    );
  }

  /** Failed ones are counted separately. */
  async freeRendersSince(by: Whose, since: number): Promise<number> {
    const [isTheirs, ...values] = whose(by);
    return this.#count(
      `renders WHERE ${isTheirs} AND credits = 0 AND status != 'failed' AND created_at > ?`,
      ...[...values, since],
    );
  }

  /**
   * Hands the next render to a worker, by `goesFirst` and then by time. It belongs to that worker
   * until the lease runs out, and only the owner can change it. With
   * `alone`, there is none while any worker is rendering.
   */
  async claimRender(
    owner: string,
    leaseUntil: number,
    { now = leaseUntil, alone = false }: { now?: number; alone?: boolean } = {},
  ): Promise<Render | undefined> {
    // Two that take the same one change the same row.
    return this.transaction(async () => {
      if (alone) {
        await this.lock([lockOf.renders], now);
        if ((await this.activeOwners(now)).length > 0) return undefined;
      }
      const row = await this.#get(
        `UPDATE renders SET status = 'rendering', attempts = attempts + 1, owner = ?,
           lease_until = ?, claimed_at = ?, video = id || '${VIDEO_OF}' || ?
         WHERE id = (
           SELECT id FROM renders WHERE status = 'queued'
           ORDER BY ${GOES_FIRST} DESC, created_at, id LIMIT 1
         ) RETURNING *`,
        ...[owner, leaseUntil, now, randomUUID()],
      );
      if (!row) return undefined;
      // What another worker said about it before.
      await this.#run('DELETE FROM progress WHERE render_id = ?', String(row.id));
      return toRender(row);
    });
  }

  /** Changes a render if the owner still has it, and returns whether it did. */
  async #updateOwned(id: string, owner: string, set: string, ...values: Value[]): Promise<boolean> {
    const sql = `UPDATE renders SET ${set} WHERE id = ? AND owner = ? AND status = 'rendering'`;
    return (await this.#run(sql, ...values, id, owner)) > 0;
  }

  /**
   * Not one that was claimed too long ago. With `progress`, also saves how far it is. A frame stays
   * until there is another one.
   */
  async renewLease(
    id: string,
    owner: string,
    leaseUntil: number,
    { claimedAfter = 0, progress }: { claimedAfter?: number; progress?: Reported | undefined } = {},
  ): Promise<boolean> {
    const renew = `UPDATE renders SET lease_until = ?
      WHERE id = ? AND owner = ? AND status = 'rendering' AND claimed_at >= ?`;
    const isRenewed = async () => (await this.#run(renew, leaseUntil, id, owner, claimedAfter)) > 0;
    if (!progress) return isRenewed();
    return this.transaction(async () => {
      if (!(await isRenewed())) return false;
      const { seconds, saidAt, frame = null } = progress;
      const save = `INSERT INTO progress (render_id, seconds, said_at, frame) VALUES (?, ?, ?, ?)
        ON CONFLICT (render_id) DO UPDATE SET seconds = excluded.seconds,
          said_at = excluded.said_at, frame = coalesce(excluded.frame, progress.frame)`;
      await this.#run(save, id, seconds, saidAt, frame);
      return true;
    });
  }

  /** How far it is, in seconds of the video. Null before the first frame. */
  async madeSeconds(id: string): Promise<number | null> {
    const row = await this.#get('SELECT seconds FROM progress WHERE render_id = ?', id);
    return row ? Number(row.seconds) : null;
  }

  /** In base64. */
  async frame(id: string): Promise<string | null> {
    const row = await this.#get('SELECT frame FROM progress WHERE render_id = ?', id);
    return row?.frame == null ? null : String(row.frame);
  }

  async hasFrame(id: string): Promise<boolean> {
    return (await this.#count('progress WHERE render_id = ? AND frame IS NOT NULL', id)) > 0;
  }

  /** Except for the covers of videos that are still there. */
  async forgetProgress(): Promise<void> {
    const isOver =
      "render_id IN (SELECT id FROM renders WHERE status != 'rendering' AND expires_at IS NULL)";
    await this.#inParts('DELETE FROM progress', 'render_id', isOver);
  }

  /** For guessing how long the queue takes. */
  async unfinishedWithProgress(): Promise<Unfinished[]> {
    const rows = await this.#all(
      `SELECT renders.id, spec, credits, created_at, duration_seconds, status, seconds, said_at,
         (SELECT max(started_at) FROM render_tries
          WHERE render_id = renders.id AND started_at >= claimed_at) AS started_at
       FROM renders LEFT JOIN progress ON render_id = renders.id
       WHERE status IN ('queued', 'rendering')`,
    );
    const number = (value: Value | undefined) => (value == null ? null : Number(value));
    return rows.map((row) => ({
      id: String(row.id),
      spec: JSON.parse(String(row.spec)),
      goesFirst: goesFirst({ credits: Number(row.credits), spec: JSON.parse(String(row.spec)) }),
      ...{ createdAt: Number(row.created_at), durationSeconds: number(row.duration_seconds) },
      rendering:
        row.status === 'rendering'
          ? {
              startedAt: number(row.started_at),
              seconds: Number(row.seconds ?? 0),
              saidAt: number(row.said_at),
            }
          : null,
    }));
  }

  /** The latest few that worked. */
  async latestFinished(): Promise<Finished[]> {
    const rows = await this.#all(
      `SELECT spec, duration_seconds, finished_at - claimed_at AS took FROM renders
       WHERE status = 'done' AND duration_seconds > 0 ORDER BY created_at DESC LIMIT 30`,
    );
    return rows.map((row) => ({
      spec: JSON.parse(String(row.spec)),
      durationSeconds: Number(row.duration_seconds),
      tookMs: Number(row.took),
    }));
  }

  /**
   * What a worker is through with since then, for what it cost. It stops counting when the lease ends:
   * after that it waited, for another worker or for someone to notice that the worker is gone.
   */
  async rendered(since: number): Promise<Rendered[]> {
    const rows = await this.#all(
      `SELECT spec, status, duration_seconds, bytes,
         least(finished_at, lease_until) - claimed_at AS took
       FROM renders
       WHERE status IN ('done', 'failed') AND created_at >= ? AND claimed_at IS NOT NULL`,
      since,
    );
    return rows.map((row) => ({
      spec: JSON.parse(String(row.spec)),
      isDone: row.status === 'done',
      durationSeconds: Number(row.duration_seconds),
      tookMs: Number(row.took),
      bytes: Number(row.bytes),
    }));
  }

  async hasTry(id: string, tryId: string): Promise<boolean> {
    return (await this.#count('render_tries WHERE id = ? AND render_id = ?', tryId, id)) > 0;
  }

  /** Called right before each time it is rendered. */
  async startTry(
    id: string,
    owner: string,
    { presets, durationSeconds }: { presets: string[]; durationSeconds: number },
    now: number,
    tryId: string = randomUUID(),
  ): Promise<boolean> {
    return this.transaction(async () => {
      const set = 'presets = ?, duration_seconds = ?';
      if (!(await this.#updateOwned(id, owner, set, JSON.stringify(presets), durationSeconds))) {
        return false;
      }
      await this.#run('DELETE FROM progress WHERE render_id = ?', id);
      const sql = 'INSERT INTO render_tries (id, render_id, started_at) VALUES (?, ?, ?)';
      await this.#run(sql, tryId, id, now);
      return true;
    });
  }

  /** Not if the same worker has claimed it again since, and is making another video. */
  async finishRender(
    id: string,
    owner: string,
    {
      video,
      now,
      expiresAt,
      bytes,
    }: Record<'now' | 'expiresAt' | 'bytes', number> & {
      video: string;
    },
  ): Promise<boolean> {
    const sql = `UPDATE renders SET status = 'done', finished_at = ?, expires_at = ?, bytes = ?
      WHERE id = ? AND owner = ? AND status = 'rendering' AND video = ?`;
    return (await this.#run(sql, now, expiresAt, bytes, id, owner, video)) > 0;
  }

  /** What the videos that are still there take, of everybody or of one account. */
  async storedBytes(accountId?: string): Promise<number> {
    const sql =
      'SELECT coalesce(sum(bytes), 0)::bigint AS bytes FROM renders WHERE expires_at IS NOT NULL';
    const row = accountId
      ? await this.#get(`${sql} AND account_id = ?`, accountId)
      : await this.#get(sql);
    return Number(row?.bytes);
  }

  /** To the account that has it now. */
  async #refundRender(id: string, now: number): Promise<void> {
    const sql =
      'SELECT account_id, coalesce(refundable, credits) AS credits FROM renders WHERE id = ?';
    const row = await this.#get(sql, id);
    if (!row || Number(row.credits) === 0) return;
    await this.addCredits(String(row.account_id), Number(row.credits), `refund:${id}`, now);
  }

  /** Marks it failed and gives the credits back. */
  async failRender(
    render: Render,
    owner: string,
    error: RenderFailure,
    now: number,
  ): Promise<boolean> {
    return this.transaction(async () => {
      const set = "status = 'failed', error = ?, finished_at = ?";
      if (!(await this.#updateOwned(render.id, owner, set, JSON.stringify(error), now)))
        return false;
      await this.#refundRender(render.id, now);
      return true;
    });
  }

  /** Returns false if it is over, or a worker has it. One that was lost by its worker still waits. */
  async cancelRender(render: Render, now: number, message = 'You canceled this'): Promise<boolean> {
    return this.transaction(async () => {
      const canceled = await this.#run(
        `UPDATE renders SET status = 'failed', error = ?, finished_at = ?
         WHERE id = ? AND (status = 'queued' OR (status = 'rendering' AND lease_until < ?))`,
        ...[JSON.stringify({ code: 'canceled', message }), now, render.id, now],
      );
      if (canceled === 0) return false;
      await this.#refundRender(render.id, now);
      return true;
    });
  }

  /** Puts it back in the queue. An attempt that was only interrupted doesn't count. */
  async requeueRender(
    id: string,
    owner: string,
    { countAttempt }: { countAttempt: boolean },
  ): Promise<boolean> {
    const attempts = countAttempt ? 'attempts' : 'attempts - 1';
    return this.#updateOwned(id, owner, `status = 'queued', attempts = ${attempts}`);
  }

  /**
   * Puts renders whose worker is gone back in the queue, or fails them if they
   * have been tried often enough. Returns the ones it found.
   */
  async releaseAbandoned(
    now: number,
    maxAttempts: number,
    error: RenderFailure,
  ): Promise<Render[]> {
    const abandoned = async () =>
      this.#all(`SELECT * FROM renders WHERE status = 'rendering' AND lease_until < ?`, now);
    if ((await abandoned()).length === 0) return [];
    // Again under the lock, since another worker may be doing the same.
    return this.transaction(async () => {
      const released: Render[] = [];
      for (const row of await abandoned()) {
        const render = toRender(row);
        const owner = String(row.owner);
        if (render.attempts >= maxAttempts) await this.failRender(render, owner, error, now);
        else await this.requeueRender(render.id, owner, { countAttempt: true });
        released.push(render);
      }
      return released;
    });
  }

  /** Workers that are rendering something right now. */
  async activeOwners(now: number): Promise<string[]> {
    return (
      await this.#all(
        "SELECT owner FROM renders WHERE status = 'rendering' AND lease_until >= ?",
        now,
      )
    ).map((row) => String(row.owner));
  }

  /** When the render that has waited longest was asked for. */
  async oldestQueued(): Promise<number | null> {
    const row = await this.#get(
      "SELECT min(created_at) AS at FROM renders WHERE status = 'queued'",
    );
    return row?.at == null ? null : Number(row.at);
  }

  /** Also the ones of accounts that were deleted. */
  async expiredRenders(now: number): Promise<{ id: string; video: string }[]> {
    const sql = `SELECT id, video FROM renders WHERE expires_at <= ?
      OR (expires_at IS NOT NULL AND account_id IN (${DELETED_ACCOUNTS}))`;
    return (await this.#all(sql, now)).map((row) => ({
      ...{ id: String(row.id), video: String(row.video) },
    }));
  }

  async markVideoDeleted(id: string): Promise<void> {
    await this.transaction(async () => {
      await this.#run('UPDATE renders SET expires_at = NULL WHERE id = ?', id);
      await this.#run('DELETE FROM progress WHERE render_id = ?', id);
    });
  }
}

/** Between the render and the claim in the name of a video. */
const VIDEO_OF = '--';
/** `goesFirst` in `tiers.ts`, as SQL. */
const GOES_FIRST = "(credits > 0 AND spec::jsonb ->> 'quality' <> '4k')";
/** An id can have it too, so this looks for the UUID at the end. What has none stays as it is. */
const renderOfVideo = (video: string) => video.replace(/--[\da-f-]{36}$/, '');

const DELETED_ACCOUNTS =
  "SELECT id FROM accounts WHERE key_hash LIKE 'closed:%' AND moved_to IS NULL";

// Never the hash of a key, which has no colon.
const closedKey = (accountId: string) => `closed:${accountId}`;
const noKey = (accountId: string) => `none:${accountId}`;

function toRender(row: Row): Render {
  const json = (value: Value | undefined) =>
    value === null || value === undefined ? null : JSON.parse(String(value));
  const number = (value: Value | undefined) =>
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
    video: row.video === null ? null : String(row.video),
  };
}
