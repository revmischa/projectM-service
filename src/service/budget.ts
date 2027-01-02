import { type RenderSpec, usualVideoBytes } from '../render/spec.ts';
import type { Store } from './store.ts';
import { creditCost, FEW_4K, type Tier, tierFor } from './tiers.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * A worker has to fetch a song to find out that no video can be made from it, which costs something too. So it looks
 * at this many songs for each video that the limit for a day allows.
 */
const SONGS_PER_RENDER = 1.5;

export interface RenderLimits {
  /** In any 24 hours. */
  perDay?: number | undefined;
  /** Of those, in 4K. With a limit, those also have to be shorter and aren't kept as long, see `FEW_4K`. */
  perDayIn4k?: number | undefined;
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
  readonly #perDayIn4k: number;
  readonly #perMonth: number;
  readonly #storedBytes: number;
  readonly #storedBytesPerAccount: number;

  constructor(store: Store, limits: RenderLimits = {}) {
    const { perDay, perDayIn4k, perMonth, storedBytes, storedBytesPerAccount } = limits;
    this.#store = store;
    this.#perDay = perDay ?? Number.POSITIVE_INFINITY;
    this.#perDayIn4k = perDayIn4k ?? Number.POSITIVE_INFINITY;
    this.#perMonth = perMonth ?? Number.POSITIVE_INFINITY;
    this.#storedBytes = storedBytes ?? Number.POSITIVE_INFINITY;
    this.#storedBytesPerAccount = storedBytesPerAccount ?? Number.POSITIVE_INFINITY;
  }

  #isFew({ quality }: Pick<RenderSpec, 'quality'>): boolean {
    return quality === '4k' && this.#perDayIn4k !== Number.POSITIVE_INFINITY;
  }

  /** What a video can be like that costs this much. */
  tierFor(spec: Pick<RenderSpec, 'quality' | 'fps'>, credits = creditCost(spec)): Tier {
    const tier = tierFor(credits);
    if (!this.#isFew(spec)) return tier;
    const { maxDurationSeconds, keepVideoMs } = FEW_4K;
    return { ...tier, maxDurationSeconds, keepVideoMs };
  }

  isOnOffer(spec: Pick<RenderSpec, 'quality' | 'fps'>): boolean {
    return !this.#isFew(spec) || spec.fps === FEW_4K.fps;
  }

  /** The same as `refusal`, for what only some qualities have a limit for. */
  async qualityRefusal(now: number, spec: Pick<RenderSpec, 'quality'>): Promise<string | null> {
    if (!this.#isFew(spec)) return null;
    const count = await this.#store.videosIn4kSince(now - DAY_MS + 1);
    if (count < this.#perDayIn4k) return null;
    return `We make ${this.#perDayIn4k} videos a day in 4K, and that many were ordered already. Try again tomorrow, or choose 1080p`;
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
