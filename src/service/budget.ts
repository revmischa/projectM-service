import { usualVideoBytes } from '../render/spec.ts';
import type { Store } from './store.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface RenderLimits {
  /** In any 24 hours. */
  perDay?: number | undefined;
  /** In a calendar month in UTC, like most bills. */
  perMonth?: number | undefined;
  /** All finished videos that are still there. */
  storedBytes?: number | undefined;
  storedBytesPerAccount?: number | undefined;
}

/** How often everyone together may render, and how much of it is kept, to limit what it can cost. */
export class RenderBudget {
  readonly #store: Store;
  readonly #perDay: number;
  readonly #perMonth: number;
  readonly #storedBytes: number;
  readonly #storedBytesPerAccount: number;

  constructor(store: Store, limits: RenderLimits = {}) {
    const { perDay, perMonth, storedBytes, storedBytesPerAccount } = limits;
    this.#store = store;
    this.#perDay = perDay ?? Number.POSITIVE_INFINITY;
    this.#perMonth = perMonth ?? Number.POSITIVE_INFINITY;
    this.#storedBytes = storedBytes ?? Number.POSITIVE_INFINITY;
    this.#storedBytesPerAccount = storedBytesPerAccount ?? Number.POSITIVE_INFINITY;
  }

  /**
   * Tells people why nothing more can be rendered and when to try again, or returns null if there is
   * room for one more. One that `isNew` comes after all that wait or are being made, so it also needs
   * the room that those will take.
   */
  refusal(now: number, { isNew = false } = {}): string | null {
    const waiting = isNew ? this.#store.rendersBeforeTry() : 0;
    const isFull = (limit: number, since: number) =>
      limit !== Number.POSITIVE_INFINITY && this.#store.triesSince(since) + waiting >= limit;
    const date = new Date(now);
    const month = (offset: number) => Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset);
    if (isFull(this.#perMonth, month(0))) {
      const next = new Intl.DateTimeFormat('en-GB', {
        ...{ day: 'numeric', month: 'long', timeZone: 'UTC' },
      }).format(month(1));
      return `We have reached our limit for this month. Try again on ${next}`;
    }
    if (isFull(this.#perDay, now - DAY_MS + 1)) {
      return 'We have reached our limit for today. Try again tomorrow';
    }
    if (this.#store.storedBytes() + (isNew ? this.#expectedBytes() : 0) >= this.#storedBytes) {
      return 'We have no room to keep more videos right now. Try again later';
    }
    return null;
  }

  /** The same for what one account keeps. */
  accountRefusal(accountId: string): string | null {
    const limit = this.#storedBytesPerAccount;
    const stored = this.#store.storedBytes(accountId);
    if (stored < limit) return null;
    const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
    return `Your videos take up ${gb(stored)} of the ${gb(limit)} an account can keep. Delete some, or wait until they expire`;
  }

  /** What the videos that wait or are being made will take. */
  #expectedBytes(): number {
    return this.#store
      .unfinished()
      .reduce((sum, { spec, seconds }) => sum + usualVideoBytes(spec, seconds), 0);
  }
}
