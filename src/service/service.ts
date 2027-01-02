import { createHash, randomBytes } from 'node:crypto';
import type { Log } from '../log.ts';
import type { PaymentEvent, Purchase } from '../payments/payments.ts';
import type { PresetCatalog } from '../presets/catalog.ts';
import { type Quality, qualitiesUpTo, type RenderSpec } from '../render/spec.ts';
import { type Storage, uploadKey, videoKey } from '../storage/storage.ts';
import { RenderBudget } from './budget.ts';
import { ServiceError } from './errors.ts';
import { isAtStoredLimit, limitsFor } from './network.ts';
import { type Finished, secondsLeft, type Unfinished } from './progress.ts';
import { newSeed, type PresetSelection, replacePresets, resolveSelection } from './selection.ts';
import { type Account, lockOf, type Render, type Store } from './store.ts';
import {
  ACCOUNTS_PER_DAY_PER_IP,
  BILLED_UPLOADS_PER_DAY,
  BILLED_UPLOADS_PER_DAY_PER_IP,
  creditCost,
  FAILED_RENDERS_PER_DAY,
  FAILED_RENDERS_PER_DAY_PER_IP,
  FEW_4K,
  FREE_RENDERS_PER_DAY,
  FREE_RENDERS_PER_DAY_PER_IP,
  KEEP_UNUSED_UPLOAD_MS,
  KEEP_UPLOAD_MS,
  MAX_QUEUED,
  MAX_UPLOAD_BYTES,
  NO_ROOM_PER_DAY,
  tierFor,
  UPLOAD_LINKS_AT_ONCE,
  UPLOADS_PER_DAY,
  UPLOADS_PER_DAY_PER_IP,
} from './tiers.ts';

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How long links to download work. */
export const LINK_MS = 60 * 60 * 1000;
/**
 * How long someone has to start an upload. That is what gets checked, so a large file on a slow connection may take
 * longer to arrive. The page starts right away, and the rest is for an agent that asks a person for the file.
 */
export const UPLOAD_LINK_MS = 5 * 60 * 1000;
/** Stripe closes a payment page after a day. */
const KEEP_CHECKOUTS_MS = DAY_MS;
/** Stripe can send a message again for up to 30 days. */
const KEEP_UNKNOWN_PAYMENTS_MS = 30 * DAY_MS;

export interface RenderRequest {
  uploadId: string;
  spec: RenderSpec;
  selection: PresetSelection;
}

export interface RetryRequest {
  /** Presets to keep in place. Everything else is replaced. */
  keep?: string[] | undefined;
  /** Presets to replace. Everything else is kept. */
  drop?: string[] | undefined;
}

export interface Caller {
  account: Account;
  /** The networks they are in, see `limitsFor`. Forgotten after a day. */
  ip: string;
  /** Repeating a request with the same key returns the first render. */
  idempotencyKey?: string | undefined;
}

export interface RenderServiceOptions {
  store: Store;
  storage: Storage;
  catalog: PresetCatalog;
  /** Given to the first account from an address each day. */
  startingCredits?: number;
  /** The best that can be ordered. */
  maxQuality?: Quality;
  budget?: RenderBudget;
  creditsForSale?: boolean;
  /** Whether we pay for each request to the storage, also if it refuses the file. */
  isUploadBilled?: boolean;
  /** Closes a payment page, so that nobody can pay there anymore. */
  expireCheckout?: ((checkout: string) => Promise<void>) | undefined;
  log?: Log;
  /** Whether nothing is being rendered, since there is no worker at the moment. */
  isPaused?: () => Promise<boolean>;
  /** Tells the worker that there is something to do, if it doesn't ask all the time. */
  ring?: () => Promise<void>;
  now?: () => number;
}

/** All that is being made or waits, and the latest that are done. */
interface Line {
  unfinished: Unfinished[];
  finished: Finished[];
  isPaused: boolean;
}
const LINE_MS = 3000;

/** What the API, the website and the MCP server all go through. */
export class RenderService {
  readonly catalog: PresetCatalog;
  readonly #store: Store;
  readonly #storage: Storage;
  readonly creditsForSale: boolean;
  readonly #startingCredits: number;
  /** What can be ordered, the best last. */
  readonly qualities: readonly Quality[];
  readonly #budget: RenderBudget;
  readonly #isUploadBilled: boolean;
  readonly #expireCheckout: (checkout: string) => Promise<void>;
  readonly #log: Log;
  readonly #isPaused: () => Promise<boolean>;
  readonly #ring: () => Promise<void>;
  readonly #now: () => number;
  #lineRead: { at: number; line: Promise<Line> } | undefined;

  constructor(options: RenderServiceOptions) {
    this.catalog = options.catalog;
    this.#store = options.store;
    this.#storage = options.storage;
    this.creditsForSale = options.creditsForSale ?? false;
    this.#startingCredits = options.startingCredits ?? 0;
    this.qualities = qualitiesUpTo(options.maxQuality ?? '4k');
    this.#budget = options.budget ?? new RenderBudget(options.store);
    this.#isUploadBilled = options.isUploadBilled ?? false;
    this.#expireCheckout = options.expireCheckout ?? (async () => {});
    this.#log = options.log ?? (() => {});
    this.#isPaused = options.isPaused ?? (async () => false);
    this.#ring = options.ring ?? (async () => {});
    this.#now = options.now ?? Date.now;
  }

  /** Everything that can be ordered, what it costs and what it is like. */
  prices() {
    return this.qualities
      .flatMap((quality) => ([30, 60] as const).map((fps) => ({ quality, fps })))
      .filter((spec) => this.#budget.isOnOffer(spec))
      .map((spec) => {
        const { maxDurationSeconds: maxSeconds, keepVideoMs } = this.#budget.tierFor(spec);
        return { ...spec, credits: creditCost(spec), maxSeconds, keptDays: keepVideoMs / DAY_MS };
      });
  }

  /** What a new account would get. Only the first one, or making more would be a way to get more. */
  async startingCredits(ip: string): Promise<number> {
    return (await this.#hasMadeAccounts(ip, 1)) ? 0 : this.#startingCredits;
  }

  async #hasMadeAccounts(ip: string, limit: number): Promise<boolean> {
    const since = this.#now() - DAY_MS;
    return isAtStoredLimit(ip, limit, (network) => this.#store.accountsSince(network, since));
  }

  async createAccount(ip: string): Promise<{ account: Account; apiKey: string }> {
    const { apiKey, keyHash } = newApiKey();
    const account = await this.createWebAccount(ip, keyHash);
    this.logNewAccount(account);
    return { account, apiKey };
  }

  /**
   * For someone on the website, who has a session instead of a key. Call `logNewAccount` once the
   * transaction around this is done.
   */
  async createWebAccount(ip: string, keyHash: string | null = null): Promise<Account> {
    const id = newId('acc');
    await this.#checkPause();
    return this.#store.transaction(async () => {
      await this.#store.lock(networkLocks(ip), this.#now());
      if (await this.#hasMadeAccounts(ip, ACCOUNTS_PER_DAY_PER_IP)) {
        throw new ServiceError('rate_limited', 'Too many new accounts from this address today');
      }
      const credits = await this.startingCredits(ip);
      await this.#store.createAccount({ id, keyHash, ip, createdAt: this.#now() });
      if (credits > 0) {
        await this.#store.addCredits(id, credits, `starting:${id}`, this.#now());
      }
      return { id, credits, creditsOwed: 0 };
    });
  }

  logNewAccount({ id, credits }: Account): void {
    this.#log('account made', { accountId: id, credits });
  }

  async authenticate(apiKey: string): Promise<Account> {
    const account = await this.#store.accountByKeyHash(hash(apiKey));
    if (!account) throw new ServiceError('unauthorized', 'Unknown API key');
    return account;
  }

  /** Safe to call again for the same purchase. */
  async addPurchase(purchase: Purchase): Promise<boolean> {
    const { payment, amount } = purchase;
    const { accountId, isClosed, isNew } = await this.#store.transaction(async () => {
      const accountId = await this.#store.currentAccount(purchase.accountId);
      if (!(await this.#store.account(accountId))) {
        throw new ServiceError('not_found', 'No such account');
      }
      await this.#store.lock([lockOf.account(accountId)], this.#now());
      const isClosed = await this.#store.isClosed(accountId);
      // Written down without credits then, so that its refund is known and this is logged once.
      const bought = { ...purchase, accountId, ...(isClosed ? { credits: 0 } : {}) };
      return { accountId, isClosed, isNew: await this.#store.addPurchase(bought, this.#now()) };
    });
    if (isClosed && isNew) {
      const details = { level: 'error', accountId, payment, amount };
      this.#log('paid after deleting the account, refund this', details);
    }
    return isNew && !isClosed;
  }

  /** Remembers a payment page until it closes by itself. */
  async addCheckout(buyer: string, checkout: string): Promise<void> {
    // The account may have been moved or deleted while the page was being made.
    const isClosed = await this.#store.transaction(async () => {
      const accountId = await this.#store.currentAccount(buyer);
      await this.#store.lock([lockOf.account(accountId)], this.#now());
      if (await this.#store.isClosed(accountId)) return true;
      await this.#store.addCheckout(checkout, accountId, this.#now());
      return false;
    });
    if (isClosed) await this.#closeCheckout(checkout);
  }

  /** If this fails and someone pays there after all, `addPurchase` reports it. */
  async #closeCheckout(checkout: string): Promise<void> {
    try {
      await this.#expireCheckout(checkout);
    } catch (error) {
      this.#log('could not close a payment page', {
        level: 'error',
        checkout,
        error: String(error),
      });
    }
  }

  /** Returns false if it changed nothing. An error makes the provider send it again later. */
  async handlePayment(event: PaymentEvent): Promise<boolean> {
    if (event.type === 'purchase') return this.addPurchase(event);
    return this.#store.returnPayment(event, this.#now());
  }

  async freeRendersLeft(account: Account): Promise<number> {
    const used = await this.#store.freeRendersSince(
      { accountId: account.id },
      this.#now() - DAY_MS,
    );
    return Math.max(0, FREE_RENDERS_PER_DAY - used);
  }

  /** No new accounts and free videos until then. What waits or is being made goes on. */
  async pauseNew(until: number): Promise<void> {
    await this.#store.savePause(until);
  }

  async #checkPause(): Promise<void> {
    if ((await this.#store.pausedUntil()) <= this.#now()) return;
    throw new ServiceError(
      'busy',
      'So many people are here today that we take nothing new. Try again tomorrow',
    );
  }

  /** It may have been closed since the request came in. */
  async #checkOpen(account: Account): Promise<void> {
    if (!(await this.#store.isClosed(account.id))) return;
    throw new ServiceError('conflict', 'This account was deleted, or moved into another one');
  }

  /** Someone could use each link again and again until it ends. */
  async #checkLinks(accountId: string, now: number): Promise<void> {
    const refusal = await this.#budget.uploadRefusal(now);
    if (refusal) throw new ServiceError('busy', refusal);
    const live = await this.#store.uploadsSince({ accountId }, now - UPLOAD_LINK_MS);
    if (live < UPLOAD_LINKS_AT_ONCE) return;
    const minutes = UPLOAD_LINK_MS / 60_000;
    const message = `You can upload ${UPLOAD_LINKS_AT_ONCE} songs in ${minutes} minutes. Wait a bit, then try again`;
    throw new ServiceError('rate_limited', message);
  }

  /** For a file of exactly this size. */
  async createUpload({ account, ip }: Pick<Caller, 'account' | 'ip'>, bytes: number) {
    if (bytes > MAX_UPLOAD_BYTES) {
      const most = MAX_UPLOAD_BYTES / 1024 / 1024;
      throw new ServiceError('upload_too_large', `Files can have up to ${most} MB`);
    }
    // No video could be ordered for it. Without a sale, all credits were given away.
    if (!this.creditsForSale) await this.#checkPause();
    const now = this.#now();
    const since = now - DAY_MS;
    const refusal = await this.#budget.refusal(now, { isNew: true });
    if (refusal) throw new ServiceError('busy', refusal);
    if (!this.creditsForSale && account.credits === 0) await this.#checkFree(account.id, ip);
    const id = newId('upl');
    await this.#store.transaction(async () => {
      const locks = [lockOf.account(account.id), ...networkLocks(ip), lockOf.uploads];
      await this.#store.lock(locks, now);
      await this.#checkOpen(account);
      if (this.#isUploadBilled) await this.#checkLinks(account.id, now);
      const [perAccount, perNetwork] = this.#isUploadBilled
        ? [BILLED_UPLOADS_PER_DAY, BILLED_UPLOADS_PER_DAY_PER_IP]
        : [UPLOADS_PER_DAY, UPLOADS_PER_DAY_PER_IP];
      if ((await this.#store.uploadsSince({ accountId: account.id }, since)) >= perAccount) {
        throw new ServiceError('rate_limited', `You can upload ${perAccount} files a day`);
      }
      if (
        await isAtStoredLimit(ip, perNetwork, (network) =>
          this.#store.uploadsSince({ ip: network }, since),
        )
      ) {
        throw tooManyNearby('files were uploaded');
      }
      await this.#store.createUpload({ id, accountId: account.id, ip, createdAt: now });
    });
    const expiresAt = now + UPLOAD_LINK_MS;
    const url = await this.#storage.uploadUrl(uploadKey(id), { bytes, expiresAt });
    this.#log('upload made', { id, accountId: account.id });
    return { id, url, expiresAt };
  }

  async createRender(caller: Caller, request: RenderRequest): Promise<Render> {
    const { uploadId, spec, selection } = request;
    const asked = hash(JSON.stringify([uploadId, spec, selection]));
    return (await this.#findRepeat(caller, asked)) ?? this.#createRender(caller, request, asked);
  }

  /** `asked` is a hash of what the caller sent, before we chose anything. */
  async #createRender(caller: Caller, request: RenderRequest, asked: string): Promise<Render> {
    const { account, ip, idempotencyKey = null } = caller;
    const selection =
      request.selection.mode === 'random'
        ? { ...request.selection, seed: request.selection.seed ?? newSeed() }
        : request.selection;
    const { quality } = request.spec;
    if (!this.qualities.includes(quality)) {
      const message = `${quality} is not on offer at the moment. The best is ${this.qualities.at(-1)}`;
      throw new ServiceError('invalid_request', message);
    }
    if (!this.#budget.isOnOffer(request.spec)) {
      const message = `${quality} is only on offer at ${FEW_4K.fps} frames per second at the moment`;
      throw new ServiceError('invalid_request', message);
    }
    if (creditCost(request.spec) === 0 || !this.creditsForSale) await this.#checkPause();
    await this.#checkUpload(account, request.uploadId);
    if (!(await this.#storage.exists(uploadKey(request.uploadId)))) {
      throw new ServiceError('upload_missing', 'PUT the file to the upload URL first');
    }
    this.#checkSelection(selection);

    const id = newId('ren');
    const credits = creditCost(request.spec);
    const render = await this.#store.transaction(async () => {
      const locks = [lockOf.account(account.id), ...networkLocks(ip), lockOf.renders];
      await this.#store.lock(locks, this.#now());
      // Again, since another request may have got here while the file was checked.
      const raced = await this.#findRepeat(caller, asked);
      if (raced) return raced;
      // The upload may be gone too, on its own or with the whole account.
      if (!(await this.#store.useUpload(request.uploadId, account.id, this.#now()))) {
        throw uploadMissing();
      }
      await this.#checkLimits(account.id, ip, credits);
      const full = await this.#budget.qualityRefusal(this.#now(), request.spec);
      if (full) throw new ServiceError('busy', full);
      const createdAt = this.#now();
      await this.#store.createRender({
        ...{ id, credits, ip, idempotencyKey, requestHash: asked, createdAt },
        ...{ accountId: account.id, uploadId: request.uploadId },
        ...{ spec: request.spec, selection },
      });
      if (credits > 0) {
        await this.#store.addCredits(account.id, -credits, `render:${id}`, createdAt);
      }
      return this.getRender(account, id);
    });
    if (render.id === id) {
      const details = { id, accountId: account.id, uploadId: request.uploadId, credits };
      this.#log('render queued', { ...details, ...request.spec, presets: selection.mode });
      // It is in the queue and paid for. The worker looks by itself, only later.
      await this.#ring().catch((error: unknown) =>
        this.#log('could not call the worker', { level: 'error', id, error: String(error) }),
      );
    }
    return render;
  }

  async #findRepeat(
    { account, idempotencyKey: key }: Caller,
    asked: string,
  ): Promise<Render | undefined> {
    const first = key ? await this.#store.renderByIdempotencyKey(account.id, key) : undefined;
    if (first && first.requestHash !== asked) {
      throw new ServiceError(
        'idempotency_key_reused',
        'This idempotency key was used for a different request. Use a new one',
      );
    }
    return first?.render;
  }

  async #checkUpload(account: Account, id: string): Promise<void> {
    if (!(await this.#store.upload(id, account.id))) throw uploadMissing();
  }

  #checkSelection(selection: PresetSelection): void {
    if (selection.mode === 'list') {
      const unknown = selection.ids.filter((id) => !this.catalog.get(id));
      if (unknown.length > 0) {
        throw new ServiceError('invalid_request', 'Some presets do not exist', { unknown });
      }
    } else if (!resolveSelection(this.catalog, selection, 1)) {
      throw new ServiceError('invalid_request', 'No presets match that filter');
    }
  }

  async #checkLimits(accountId: string, ip: string, credits: number): Promise<void> {
    const since = this.#now() - DAY_MS;
    const refusal = await this.#budget.refusal(this.#now(), { isNew: true });
    if (refusal) throw new ServiceError('busy', refusal);
    if (
      (await this.#store.failedRendersSince({ accountId }, since)) >= FAILED_RENDERS_PER_DAY ||
      (await isAtStoredLimit(ip, FAILED_RENDERS_PER_DAY_PER_IP, (network) =>
        this.#store.failedRendersSince({ ip: network }, since),
      ))
    ) {
      throw new ServiceError(
        'rate_limited',
        'Too many of your videos failed today. Try again tomorrow, with another song or other presets',
      );
    }
    const noRoom = await this.#budget.accountRefusal(accountId);
    if (noRoom) throw new ServiceError('rate_limited', noRoom);
    if ((await this.#store.rendersWithoutRoom(accountId, since)) >= NO_ROOM_PER_DAY) {
      throw new ServiceError('busy', 'We have no room for your videos today. Try again tomorrow');
    }
    const { maxActive } = tierFor(credits);
    if ((await this.#store.activeRenders(accountId)) >= maxActive) {
      throw new ServiceError(
        'rate_limited',
        `You can have ${maxActive} unfinished at a time. Wait for one to finish`,
      );
    }
    if (credits > 0) {
      const available = (await this.#store.account(accountId))?.credits ?? 0;
      if (available < credits) {
        const buy = this.creditsForSale
          ? 'POST /v1/checkout returns a page where a person can buy more'
          : 'They are not for sale yet';
        const message = `This costs ${credits} credits and you have ${available}. ${buy}`;
        throw new ServiceError('insufficient_credits', message, { cost: credits, available });
      }
      return;
    }
    if ((await this.#store.queuedRenders()) >= MAX_QUEUED) {
      throw new ServiceError('busy', 'Too many videos are waiting. Try again in a few minutes');
    }
    await this.#checkFree(accountId, ip);
  }

  /** Whether there is a free video left for this account and where it comes from. */
  async #checkFree(accountId: string, ip: string): Promise<void> {
    const since = this.#now() - DAY_MS;
    if ((await this.#store.freeRendersSince({ accountId }, since)) >= FREE_RENDERS_PER_DAY) {
      throw new ServiceError(
        'rate_limited',
        `You get ${FREE_RENDERS_PER_DAY} free videos a day. Try again tomorrow or use credits`,
      );
    }
    if (
      await isAtStoredLimit(ip, FREE_RENDERS_PER_DAY_PER_IP, (network) =>
        this.#store.freeRendersSince({ ip: network }, since),
      )
    ) {
      throw tooManyNearby('free videos were made');
    }
  }

  /** The same song and settings with some or all presets replaced. */
  async retryRender(caller: Caller, id: string, { keep, drop }: RetryRequest): Promise<Render> {
    const asked = hash(JSON.stringify(['retry', id, keep, drop]));
    const repeated = await this.#findRepeat(caller, asked);
    if (repeated) return repeated;
    const { uploadId, spec, selection, presets, status } = await this.getRender(caller.account, id);
    if (status === 'queued' || status === 'rendering') {
      throw new ServiceError('conflict', 'It has not finished yet');
    }
    const unknown = [...(keep ?? []), ...(drop ?? [])].filter((p) => !presets?.includes(p));
    if (unknown.length > 0) {
      throw new ServiceError('invalid_request', 'Some presets are not in this video', { unknown });
    }
    if (!presets) {
      // It failed before any were chosen.
      const again = selection.mode === 'random' ? { ...selection, seed: newSeed() } : selection;
      return this.#createRender(caller, { uploadId, spec, selection: again }, asked);
    }
    const kept = new Set(keep ?? (drop ? presets : []));
    for (const dropped of drop ?? []) kept.delete(dropped);
    const ids = replacePresets(this.catalog, presets, (p) => kept.has(p), selection.filter);
    if (!ids) {
      throw new ServiceError('invalid_request', 'The filter has no other presets left to try');
    }
    // Remember what was turned down, so that the next retry doesn't bring it back.
    const rejected = presets.filter((p) => !kept.has(p));
    const exclude = [...new Set([...rejected, ...(selection.filter.exclude ?? [])])].slice(0, 1000);
    const next = { mode: 'list' as const, ids, filter: { ...selection.filter, exclude } };
    return this.#createRender(caller, { uploadId, spec, selection: next }, asked);
  }

  async getRender(account: Account, id: string): Promise<Render> {
    const render = await this.#store.render(id, account.id);
    if (!render) throw new ServiceError('not_found', 'No such video');
    return render;
  }

  async listRenders(account: Account, limit: number): Promise<Render[]> {
    return this.#store.renders(account.id, limit);
  }

  async queuePosition(render: Render): Promise<number | null> {
    return render.status === 'queued' ? await this.#store.queuePosition(render) : null;
  }

  /**
   * How far one is that isn't done, and a guess at when it will be. That is null while nothing is
   * rendered because the worker is gone.
   */
  async progress(render: Render): Promise<{ made: number; secondsLeft: number | null } | null> {
    const { id, status, durationSeconds } = render;
    if (status !== 'queued' && status !== 'rendering') return null;
    const now = this.#now();
    let line = await this.#line();
    // Asked for just now.
    if (!line.unfinished.some((one) => one.id === id)) line = await this.#line({ fresh: true });
    const left = secondsLeft(id, { ...line, now });
    // It got done in the meantime.
    if (left === null) return null;
    const seconds = status === 'rendering' ? await this.#store.madeSeconds(id) : null;
    const made = durationSeconds && seconds ? Math.min(1, seconds / durationSeconds) : 0;
    return { made, secondsLeft: line.isPaused ? null : left };
  }

  /** What the guesses go by. Everyone who waits asks all the time, so they share it for a moment. */
  #line({ fresh = false } = {}): Promise<Line> {
    const now = this.#now();
    if (!fresh && this.#lineRead && now - this.#lineRead.at < LINE_MS) return this.#lineRead.line;
    const line = Promise.all([
      this.#store.unfinishedWithProgress(),
      this.#store.latestFinished(),
      this.#isPaused(),
    ]).then(([unfinished, finished, isPaused]) => ({ unfinished, finished, isPaused }));
    const read = { at: now, line };
    this.#lineRead = read;
    line.catch(() => {
      if (this.#lineRead === read) this.#lineRead = undefined;
    });
    return line;
  }

  /** Whether a finished video that is still there has a picture. */
  async hasCover(render: Render): Promise<boolean> {
    return this.videoUrl(render) !== null && this.#store.hasFrame(render.id);
  }

  /** The latest picture of a video that is being made, or the cover of a finished one, as a JPEG. */
  async frame(
    account: Account,
    id: string,
  ): Promise<{ jpeg: Buffer<ArrayBuffer>; isCover: boolean }> {
    const render = await this.getRender(account, id);
    const isCover = this.videoUrl(render) !== null;
    const isThere = isCover || render.status === 'rendering';
    const frame = isThere ? await this.#store.frame(id) : null;
    if (!frame) throw new ServiceError('not_found', 'There is no picture of it at the moment');
    return { jpeg: Buffer.from(frame, 'base64'), isCover };
  }

  /** A temporary link, or null if there is no video. */
  videoUrl({ id, status, expiresAt, video }: Render): string | null {
    const now = this.#now();
    if (status !== 'done' || !video || expiresAt === null || expiresAt <= now) return null;
    return this.#storage.downloadUrl(videoKey(video), {
      filename: `projectm-${id.slice(-8)}.mp4`,
      expiresAt: Math.min(expiresAt, now + LINK_MS),
    });
  }

  /** Deletes the file. Videos made from it stay, but can't be retried. */
  async deleteUpload(account: Account, id: string): Promise<void> {
    await this.#store.transaction(async () => {
      if (!(await this.#store.upload(id, account.id))) {
        throw new ServiceError('not_found', 'No such upload, or it has been deleted already');
      }
      if (await this.#store.isUploadInUse(id)) {
        throw new ServiceError('conflict', 'A video is being made from it. Cancel that first');
      }
      await this.#store.markUploadDeleted(id, this.#now());
    });
    await this.#storage.delete(uploadKey(id));
    this.#log('upload deleted', { id, accountId: account.id });
  }

  /**
   * Deletes the files, closes payment pages and makes the key and every sign-in useless. Of more than
   * 200 videos, the rest is deleted by the next `cleanUp`. Until then only a link from before opens them.
   * What stays is needed for the limits and the books, and says nothing about who it was. An API key isn't
   * enough for an account with a sign-in: `confirmed` says that its owner just signed in.
   */
  async deleteAccount(account: Account, { confirmed = false } = {}): Promise<void> {
    const { uploads, videos, checkouts } = await this.#store.transaction(async () => {
      await this.#store.lock([lockOf.account(account.id)], this.#now());
      await this.#checkOpen(account);
      if (!confirmed && (await this.#store.signIns(account.id)).length > 0) {
        const message =
          'This account has a sign-in, so only its owner can delete it, on the website';
        throw new ServiceError('website_only', message);
      }
      for (const render of await this.#store.unfinishedRenders(account.id)) {
        if (await this.#store.isBeingRendered(render, this.#now())) {
          const message = 'A video is being rendered. Try again when it is done';
          throw new ServiceError('conflict', message);
        }
        await this.#store.cancelRender(render, this.#now());
      }
      return this.#store.closeAccount(account.id, this.#now());
    });
    for (const id of uploads) await this.#storage.delete(uploadKey(id));
    for (const video of videos) await this.#storage.delete(videoKey(video));
    for (const id of checkouts) await this.#closeCheckout(id);
    const counts = { uploads: uploads.length, videos: videos.length };
    this.#log('account deleted', { accountId: account.id, ...counts });
  }

  /**
   * Deletes the video, or cancels it if it is still waiting. The record stays, or deleting would
   * reset the daily limit.
   */
  async deleteVideo(account: Account, id: string, reason?: string): Promise<void> {
    const { isCanceled, video } = await this.#store.transaction(async () => {
      const render = await this.getRender(account, id);
      if (await this.#store.isBeingRendered(render, this.#now())) {
        throw new ServiceError('conflict', 'It is being rendered. Try again when it is done');
      }
      const isCanceled = await this.#store.cancelRender(render, this.#now(), reason);
      return { isCanceled, video: render.video };
    });
    const details = { id, accountId: account.id };
    if (isCanceled) return this.#log('render canceled', details);
    if (video) await this.#storage.delete(videoKey(video));
    await this.#store.markVideoDeleted(id);
    this.#log('video deleted', details);
  }

  /**
   * For complaints: deletes a song with all its videos, whoever they belong to, and closes the account if
   * asked to. Can be repeated, also when a part of it is done.
   */
  async takeDown(name: string, { closeAccount = false } = {}) {
    const renders = await this.#store.rendersOfSameSong(name);
    const [first] = renders;
    const account = first && (await this.#store.account(first.accountId));
    if (!account) throw new ServiceError('not_found', 'No such video');
    for (const { id } of renders) await this.deleteVideo(account, id, 'We took this down');
    if (await this.#store.upload(first.uploadId, account.id)) {
      await this.deleteUpload(account, first.uploadId);
    }
    if (closeAccount && !(await this.#store.isClosed(account.id))) {
      await this.deleteAccount(account, { confirmed: true });
    }
    const done = { accountId: account.id, uploadId: first.uploadId, videos: renders.length };
    this.#log('taken down', { ...done, closeAccount });
    return done;
  }

  /**
   * Deletes what is past its time. A step that fails is logged and doesn't keep the others from
   * running. This never throws, since all that a caller could do is to call it again later. False if
   * something is left.
   */
  async cleanUp(): Promise<boolean> {
    let ok = true;
    const now = this.#now();
    const steps: Record<string, () => Promise<unknown>> = {
      addresses: () => this.#store.forgetAddresses(now - DAY_MS),
      'closed accounts': () => this.#store.finishClosing(),
      requests: () => this.#store.forgetRequests(Math.floor(now / MINUTE_MS)),
      downloads: () => this.#store.forgetDownloads(now),
      sessions: () => this.#store.forgetSessions(now),
      progress: () => this.#store.forgetProgress(),
      checkouts: () => this.#store.forgetCheckouts(now - KEEP_CHECKOUTS_MS),
      payments: () => this.#store.forgetUnknownPayments(now - KEEP_UNKNOWN_PAYMENTS_MS),
      videos: () => this.#deleteExpiredVideos(now),
      uploads: () => this.#deleteStaleUploads(now),
      // Also what was left when an earlier clean-up was interrupted.
      leftovers: async () =>
        this.#storage.deleteLeftovers(
          (keys) => this.#store.knownFiles(keys),
          now - KEEP_UNUSED_UPLOAD_MS,
          await this.#store.origin(),
        ),
    };
    for (const [step, run] of Object.entries(steps)) {
      try {
        if ((await run()) === false) ok = false;
      } catch (error) {
        ok = false;
        this.#log('clean up failed', { level: 'error', step, error: String(error) });
      }
    }
    return ok;
  }

  async #deleteExpiredVideos(now: number): Promise<boolean> {
    const expired = await this.#store.expiredRenders(now);
    return this.#each('videos', expired, async ({ id, video }) => {
      await this.#storage.delete(videoKey(video));
      await this.#store.markVideoDeleted(id);
    });
  }

  async #deleteStaleUploads(now: number): Promise<boolean> {
    const created = {
      usedBefore: now - KEEP_UPLOAD_MS,
      unusedBefore: now - KEEP_UNUSED_UPLOAD_MS,
    };
    // A file that stays belongs to nothing now, so it goes with the leftovers another time.
    const stale = await this.#store.deleteStaleUploads(created, now);
    const uploads = stale.map((id) => ({ id }));
    return this.#each('uploads', uploads, ({ id }) => this.#storage.delete(uploadKey(id)));
  }

  /** One that can't be deleted is logged, and doesn't keep the others. False if one is still there. */
  async #each<T extends { id: string }>(
    kind: string,
    files: T[],
    remove: (file: T) => Promise<void>,
  ): Promise<boolean> {
    let count = 0;
    for (const file of files) {
      try {
        await remove(file);
        count++;
      } catch (error) {
        this.#log('could not delete a file', { level: 'error', id: file.id, error: String(error) });
      }
    }
    if (count > 0) this.#log('deleted what was past its time', { kind, count });
    return count === files.length;
  }
}

const uploadMissing = () =>
  new ServiceError('not_found', 'No such upload, or it has been deleted. Upload it again');

/** Many people can share an address, such as on a phone, so it may be the first try of this one. */
const tooManyNearby = (what: string) =>
  new ServiceError('rate_limited', `Too many ${what} from your network today. Try again tomorrow`);

const networkLocks = (ip: string) => limitsFor(ip, 0).map(({ network }) => lockOf.network(network));

/** Only a hash is stored, so a leaked database doesn't leak keys. */
export function newApiKey(prefix = 'pm') {
  const apiKey = newId(prefix);
  return { apiKey, keyHash: hash(apiKey) };
}

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(18).toString('base64url')}`;
}

export function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
