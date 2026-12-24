import type { Store } from './store.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface RenderLimits {
  /** In any 24 hours. */
  perDay?: number | undefined;
  /** In a calendar month in UTC, like most bills. */
  perMonth?: number | undefined;
}

/** How often everyone together may render, to put a limit on what it can cost. */
export class RenderBudget {
  readonly #store: Store;
  readonly #perDay: number;
  readonly #perMonth: number;

  constructor(store: Store, { perDay, perMonth }: RenderLimits = {}) {
    this.#store = store;
    this.#perDay = perDay ?? Number.POSITIVE_INFINITY;
    this.#perMonth = perMonth ?? Number.POSITIVE_INFINITY;
  }

  /**
   * Tells people why nothing more can be rendered and when to try again, or returns
   * null if there is room for one more, on top of `waiting` others.
   */
  refusal(now: number, waiting = 0): string | null {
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
    return null;
  }
}
