import { usualVideoBytes } from '../render/spec.ts';
import type { Store } from './store.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * A worker has to fetch a song to find out that no video can be made from it, which costs something too. So it looks
 * at this many songs for each video that the limit for a day allows.
 */
const SONGS_PER_RENDER = 1.5;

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
   * the room that those will take. One that `isFetched` has had its look at the song.
   */
  async refusal(now: number, { isNew = false, isFetched = false } = {}): Promise<string | null> {
    const waiting = isNew ? await this.#store.rendersBeforeTry() : 0;
    const isFull = async (limit: number, since: number) =>
      limit !== Number.POSITIVE_INFINITY &&
      (await this.#store.triesSince(since)) + waiting >= limit;
    const date = new Date(now);
    const month = (offset: number) => Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset);
    if (await isFull(this.#perMonth, month(0))) {
      const next = new Intl.DateTimeFormat('en-GB', {
        ...{ day: 'numeric', month: 'long', timeZone: 'UTC' },
      }).format(month(1));
      return `We have reached our limit for this month. Try again on ${next}`;
    }
    if (
      (await isFull(this.#perDay, now - DAY_MS + 1)) ||
      (!isFetched && (await this.#hasFetchedAll(now - DAY_MS + 1, isNew)))
    ) {
      return 'We have reached our limit for today. Try again tomorrow';
    }
    if (
      (await this.#store.storedBytes()) + (isNew ? await this.#expectedBytes() : 0) >=
      this.#storedBytes
    ) {
      return 'We have no room to keep more videos right now. Try again later';
    }
    return null;
  }

  /**
   * Whether everybody together has asked for as many links to send a song as a day has room for. Each can be used again
   * until it ends, which costs something too.
   */
  async uploadRefusal(now: number): Promise<string | null> {
    if (this.#perDay === Number.POSITIVE_INFINITY) return null;
    const isFull =
      (await this.#store.allUploadsSince(now - DAY_MS)) >= this.#perDay * SONGS_PER_RENDER;
    return isFull ? 'We have reached our limit for today. Try again tomorrow' : null;
  }

  async #hasFetchedAll(since: number, isNew: boolean): Promise<boolean> {
    if (this.#perDay === Number.POSITIVE_INFINITY) return false;
    const waiting = isNew ? await this.#store.queuedRenders() : 0;
    return (await this.#store.songsSince(since)) + waiting >= this.#perDay * SONGS_PER_RENDER;
  }

  /** The same for what one account keeps. */
  async accountRefusal(accountId: string): Promise<string | null> {
    const limit = this.#storedBytesPerAccount;
    const stored = await this.#store.storedBytes(accountId);
    if (stored < limit) return null;
    const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
    return `Your videos take up ${gb(stored)} of the ${gb(limit)} an account can keep. Delete some, or wait until they expire`;
  }

  /** What the videos that wait or are being made will take. */
  async #expectedBytes(): Promise<number> {
    return (await this.#store.unfinished()).reduce(
      (sum, { spec, seconds }) => sum + usualVideoBytes(spec, seconds),
      0,
    );
  }
}
