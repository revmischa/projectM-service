import type { Storage } from '../storage/storage.ts';
import { uploadKey, videoKey } from '../storage/storage.ts';
import { RenderBudget } from './budget.ts';
import type { Render, RenderFailure, Store } from './store.ts';
import { tierFor } from './tiers.ts';

/** How often a render is started when the process dies halfway, or Docker fails. */
export const MAX_ATTEMPTS = 2;
/** A worker that hasn't renewed its lease for this long is taken to be dead. */
export const LEASE_MS = 60_000;

/** What a worker needs to know about a render. Not whose it is. */
export type Job = Pick<Render, 'id' | 'uploadId' | 'spec' | 'selection' | 'credits' | 'attempts'>;

/**
 * A worker's side of the service. `owner` is the worker's own random name. What returns a
 * boolean says whether the render still belonged to that worker, and does nothing if not.
 */
export interface Queue {
  /**
   * The next render, if there is one. `tookOver` means that another worker is gone, and may
   * have left files and containers. Then there is no job yet, so that those can go first.
   */
  claim(owner: string): Promise<{ job?: Job | undefined; tookOver?: boolean }>;
  /** Has to be called more often than once per lease. */
  renew(id: string, owner: string): Promise<boolean>;
  /** Copies the song to a local file. */
  fetchUpload(job: Job, owner: string, path: string): Promise<void>;
  /** Called before each time it is rendered. Throws a LimitReachedError if that is too often. */
  startTry(
    id: string,
    owner: string,
    chosen: { presets: string[]; durationSeconds: number },
  ): Promise<boolean>;
  /** Takes the file away. */
  storeVideo(id: string, owner: string, path: string): Promise<void>;
  finish(id: string, owner: string): Promise<boolean>;
  /** Puts it back. An attempt that was only interrupted doesn't count. */
  requeue(id: string, owner: string, options: { countAttempt: boolean }): Promise<boolean>;
  fail(id: string, owner: string, failure: RenderFailure): Promise<boolean>;
  activeOwners(): Promise<string[]>;
}

/** Our limit was reached before this could be rendered. The message is for people. */
export class LimitReachedError extends Error {
  override name = 'LimitReachedError';
}

/** What people get to know when it isn't their fault. */
export const internalError: RenderFailure = {
  code: 'internal',
  message: 'Something went wrong on our side. Any credits were returned, please try again',
};

export interface LocalQueueOptions {
  store: Store;
  storage: Storage;
  budget?: RenderBudget;
  leaseMs?: number;
  log?: (message: string, details: Record<string, unknown>) => void;
  now?: () => number;
}

/** The queue in our own database, with our own clock and limits. */
export class LocalQueue implements Queue {
  readonly #store: Store;
  readonly #storage: Storage;
  readonly #budget: RenderBudget;
  readonly #leaseMs: number;
  readonly #log: NonNullable<LocalQueueOptions['log']>;
  readonly #now: () => number;

  constructor(options: LocalQueueOptions) {
    this.#store = options.store;
    this.#storage = options.storage;
    this.#budget = options.budget ?? new RenderBudget(options.store);
    this.#leaseMs = options.leaseMs ?? LEASE_MS;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? Date.now;
  }

  async claim(owner: string) {
    const now = this.#now();
    const abandoned = this.#store.releaseAbandoned(now, MAX_ATTEMPTS, internalError);
    for (const { id } of abandoned) this.#log('took over a render', { id });
    if (abandoned.length > 0) return { tookOver: true };
    // What waits stays in the queue until there is room for it again.
    if (this.#budget.refusal(now)) return {};
    return { job: this.#store.claimRender(owner, now + this.#leaseMs) };
  }

  async renew(id: string, owner: string) {
    return this.#store.renewLease(id, owner, this.#now() + this.#leaseMs);
  }

  async fetchUpload({ uploadId }: Job, _owner: string, path: string) {
    await this.#storage.fetch(uploadKey(uploadId), path);
  }

  async startTry(
    id: string,
    owner: string,
    chosen: { presets: string[]; durationSeconds: number },
  ) {
    return this.#store.transaction(() => {
      const now = this.#now();
      const refusal = this.#budget.refusal(now);
      if (refusal) throw new LimitReachedError(refusal);
      return this.#store.startTry(id, owner, chosen, now);
    });
  }

  async storeVideo(id: string, _owner: string, path: string) {
    await this.#storage.store(videoKey(id), path);
  }

  async finish(id: string, owner: string) {
    const render = this.#store.renderOf(id, owner);
    if (!render) return false;
    const now = this.#now();
    return this.#store.finishRender(id, owner, now, now + tierFor(render.credits).keepVideoMs);
  }

  async requeue(id: string, owner: string, options: { countAttempt: boolean }) {
    return this.#store.requeueRender(id, owner, options);
  }

  async fail(id: string, owner: string, failure: RenderFailure) {
    const render = this.#store.renderOf(id, owner);
    return render ? this.#store.failRender(render, owner, failure, this.#now()) : false;
  }

  async activeOwners() {
    return this.#store.activeOwners(this.#now());
  }
}
