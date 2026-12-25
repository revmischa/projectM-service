import { createHash, randomBytes } from 'node:crypto';
import type { PaymentEvent, Purchase } from '../payments/payments.ts';
import type { PresetCatalog } from '../presets/catalog.ts';
import type { RenderSpec } from '../render/spec.ts';
import { type Storage, uploadKey, videoKey } from '../storage/storage.ts';
import { RenderBudget } from './budget.ts';
import { ServiceError } from './errors.ts';
import { isAtLimit } from './network.ts';
import { newSeed, type PresetSelection, replacePresets, resolveSelection } from './selection.ts';
import type { Account, Render, Store } from './store.ts';
import {
  ACCOUNTS_PER_DAY_PER_IP,
  creditCost,
  FAILED_RENDERS_PER_DAY,
  FAILED_RENDERS_PER_DAY_PER_IP,
  FREE_RENDERS_PER_DAY,
  FREE_RENDERS_PER_DAY_PER_IP,
  KEEP_UNUSED_UPLOAD_MS,
  KEEP_UPLOAD_MS,
  MAX_QUEUED,
  MAX_UPLOAD_BYTES,
  NO_ROOM_PER_DAY,
  tierFor,
  UPLOADS_PER_DAY,
  UPLOADS_PER_DAY_PER_IP,
} from './tiers.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long links to upload and to download work. */
export const LINK_MS = 60 * 60 * 1000;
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
  budget?: RenderBudget;
  creditsForSale?: boolean;
  /** Closes a payment page, so that nobody can pay there anymore. */
  expireCheckout?: ((checkout: string) => Promise<void>) | undefined;
  log?: (message: string, details: Record<string, unknown>) => void;
  now?: () => number;
}

/** What the API, the website and the MCP server all go through. */
export class RenderService {
  readonly catalog: PresetCatalog;
  readonly #store: Store;
  readonly #storage: Storage;
  readonly creditsForSale: boolean;
  readonly #startingCredits: number;
  readonly #budget: RenderBudget;
  readonly #expireCheckout: (checkout: string) => Promise<void>;
  readonly #log: (message: string, details: Record<string, unknown>) => void;
  readonly #now: () => number;

  constructor(options: RenderServiceOptions) {
    this.catalog = options.catalog;
    this.#store = options.store;
    this.#storage = options.storage;
    this.creditsForSale = options.creditsForSale ?? false;
    this.#startingCredits = options.startingCredits ?? 0;
    this.#budget = options.budget ?? new RenderBudget(options.store);
    this.#expireCheckout = options.expireCheckout ?? (async () => {});
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? Date.now;
  }

  /** What a new account would get. Only the first one, or making more would be a way to get more. */
  startingCredits(ip: string): number {
    return this.#hasMadeAccounts(ip, 1) ? 0 : this.#startingCredits;
  }

  #hasMadeAccounts(ip: string, limit: number): boolean {
    const since = this.#now() - DAY_MS;
    return isAtLimit(ip, limit, (network) => this.#store.accountsSince(network, since));
  }

  createAccount(ip: string): { account: Account; apiKey: string } {
    const { apiKey, keyHash } = newApiKey();
    return { account: this.createWebAccount(ip, keyHash), apiKey };
  }

  /** For someone on the website, who has a session instead of a key. */
  createWebAccount(ip: string, keyHash: string | null = null): Account {
    if (this.#hasMadeAccounts(ip, ACCOUNTS_PER_DAY_PER_IP)) {
      throw new ServiceError('rate_limited', 'Too many new accounts from this address today');
    }
    const credits = this.startingCredits(ip);
    const id = newId('acc');
    this.#store.transaction(() => {
      this.#store.createAccount({ id, keyHash, ip, createdAt: this.#now() });
      if (credits > 0) {
        this.#store.addCredits(id, credits, `starting:${id}`, this.#now());
      }
    });
    return { id, credits, creditsOwed: 0 };
  }

  authenticate(apiKey: string): Account {
    const account = this.#store.accountByKeyHash(hash(apiKey));
    if (!account) throw new ServiceError('unauthorized', 'Unknown API key');
    return account;
  }

  /** Safe to call again for the same purchase. */
  addPurchase(purchase: Purchase): boolean {
    const { payment, amount } = purchase;
    return this.#store.transaction(() => {
      const accountId = this.#store.currentAccount(purchase.accountId);
      if (!this.#store.account(accountId)) throw new ServiceError('not_found', 'No such account');
      const bought = { ...purchase, accountId };
      if (!this.#store.isClosed(accountId)) return this.#store.addPurchase(bought, this.#now());
      // Written down without credits, so that its refund is known and this is logged once.
      if (this.#store.addPurchase({ ...bought, credits: 0 }, this.#now())) {
        const details = { level: 'error', accountId, payment, amount };
        this.#log('paid after deleting the account, refund this', details);
      }
      return false;
    });
  }

  /** Remembers a payment page until it closes by itself. */
  async addCheckout(buyer: string, checkout: string): Promise<void> {
    // The account may have been moved or deleted while the page was being made.
    const accountId = this.#store.currentAccount(buyer);
    if (this.#store.isClosed(accountId)) await this.#closeCheckout(checkout);
    else this.#store.addCheckout(checkout, accountId, this.#now());
  }

  /** If this fails and someone pays there after all, `addPurchase` reports it. */
  async #closeCheckout(checkout: string): Promise<void> {
    try {
      await this.#expireCheckout(checkout);
    } catch (error) {
      this.#log('could not close a payment page', { checkout, error: String(error) });
    }
  }

  /** Returns false if it changed nothing. An error makes the provider send it again later. */
  handlePayment(event: PaymentEvent): boolean {
    if (event.type === 'purchase') return this.addPurchase(event);
    return this.#store.returnPayment(event, this.#now());
  }

  freeRendersLeft(account: Account): number {
    const used = this.#store.freeRendersSince({ accountId: account.id }, this.#now() - DAY_MS);
    return Math.max(0, FREE_RENDERS_PER_DAY - used);
  }

  /** It may have been closed since the request came in. */
  #checkOpen(account: Account): void {
    if (!this.#store.isClosed(account.id)) return;
    throw new ServiceError('conflict', 'This account was deleted, or moved into another one');
  }

  createUpload({ account, ip }: Pick<Caller, 'account' | 'ip'>) {
    this.#checkOpen(account);
    const now = this.#now();
    const since = now - DAY_MS;
    if (
      this.#store.uploadsSince({ accountId: account.id }, since) >= UPLOADS_PER_DAY ||
      isAtLimit(ip, UPLOADS_PER_DAY_PER_IP, (network) =>
        this.#store.uploadsSince({ ip: network }, since),
      )
    ) {
      throw new ServiceError('rate_limited', `You can upload ${UPLOADS_PER_DAY} files a day`);
    }
    const id = newId('upl');
    this.#store.createUpload({ id, accountId: account.id, ip, createdAt: now });
    const expiresAt = now + LINK_MS;
    const url = this.#storage.uploadUrl(uploadKey(id), { maxBytes: MAX_UPLOAD_BYTES, expiresAt });
    return { id, url, expiresAt, maxBytes: MAX_UPLOAD_BYTES };
  }

  async createRender(caller: Caller, request: RenderRequest): Promise<Render> {
    const { uploadId, spec, selection } = request;
    const asked = hash(JSON.stringify([uploadId, spec, selection]));
    return this.#findRepeat(caller, asked) ?? this.#createRender(caller, request, asked);
  }

  /** `asked` is a hash of what the caller sent, before we chose anything. */
  async #createRender(caller: Caller, request: RenderRequest, asked: string): Promise<Render> {
    const { account, ip, idempotencyKey = null } = caller;
    const selection =
      request.selection.mode === 'random'
        ? { ...request.selection, seed: request.selection.seed ?? newSeed() }
        : request.selection;
    this.#checkUpload(account, request.uploadId);
    if (!(await this.#storage.exists(uploadKey(request.uploadId)))) {
      throw new ServiceError('upload_missing', 'PUT the file to the upload URL first');
    }
    this.#checkSelection(selection);

    const id = newId('ren');
    const credits = creditCost(request.spec);
    return this.#store.transaction(() => {
      // Again, since another request may have got here while the file was checked.
      const raced = this.#findRepeat(caller, asked);
      if (raced) return raced;
      // The upload may be gone too, on its own or with the whole account.
      this.#checkUpload(account, request.uploadId);
      this.#checkLimits(account.id, ip, credits);
      const createdAt = this.#now();
      this.#store.createRender({
        ...{ id, credits, ip, idempotencyKey, requestHash: asked, createdAt },
        ...{ accountId: account.id, uploadId: request.uploadId },
        ...{ spec: request.spec, selection },
      });
      if (credits > 0) this.#store.addCredits(account.id, -credits, `render:${id}`, createdAt);
      return this.getRender(account, id);
    });
  }

  #findRepeat({ account, idempotencyKey: key }: Caller, asked: string): Render | undefined {
    const first = key ? this.#store.renderByIdempotencyKey(account.id, key) : undefined;
    if (first && first.requestHash !== null && first.requestHash !== asked) {
      throw new ServiceError(
        'idempotency_key_reused',
        'This idempotency key was used for a different request. Use a new one',
      );
    }
    return first?.render;
  }

  #checkUpload(account: Account, id: string): void {
    if (!this.#store.upload(id, account.id)) {
      throw new ServiceError(
        'not_found',
        'No such upload, or it has been deleted. Upload it again',
      );
    }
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

  #checkLimits(accountId: string, ip: string, credits: number): void {
    const since = this.#now() - DAY_MS;
    const refusal = this.#budget.refusal(this.#now(), this.#store.rendersBeforeTry());
    if (refusal) throw new ServiceError('busy', refusal);
    if (
      this.#store.failedRendersSince({ accountId }, since) >= FAILED_RENDERS_PER_DAY ||
      isAtLimit(ip, FAILED_RENDERS_PER_DAY_PER_IP, (network) =>
        this.#store.failedRendersSince({ ip: network }, since),
      )
    ) {
      throw new ServiceError(
        'rate_limited',
        'Too many of your videos failed today. Try again tomorrow, with another song or other presets',
      );
    }
    const noRoom = this.#budget.accountRefusal(accountId);
    if (noRoom) throw new ServiceError('rate_limited', noRoom);
    if (this.#store.rendersWithoutRoom(accountId, since) >= NO_ROOM_PER_DAY) {
      throw new ServiceError('busy', 'We have no room for your videos today. Try again tomorrow');
    }
    const { maxActive } = tierFor(credits);
    if (this.#store.activeRenders(accountId) >= maxActive) {
      throw new ServiceError(
        'rate_limited',
        `You can have ${maxActive} unfinished at a time. Wait for one to finish`,
      );
    }
    if (credits > 0) {
      const available = this.#store.account(accountId)?.credits ?? 0;
      if (available < credits) {
        const buy = this.creditsForSale
          ? 'POST /v1/checkout returns a page where a person can buy more'
          : 'They are not for sale yet';
        const message = `This costs ${credits} credits and you have ${available}. ${buy}`;
        throw new ServiceError('insufficient_credits', message, { cost: credits, available });
      }
      return;
    }
    if (this.#store.queuedRenders() >= MAX_QUEUED) {
      throw new ServiceError('busy', 'Too many videos are waiting. Try again in a few minutes');
    }
    if (
      this.#store.freeRendersSince({ accountId }, since) >= FREE_RENDERS_PER_DAY ||
      isAtLimit(ip, FREE_RENDERS_PER_DAY_PER_IP, (network) =>
        this.#store.freeRendersSince({ ip: network }, since),
      )
    ) {
      throw new ServiceError(
        'rate_limited',
        `You get ${FREE_RENDERS_PER_DAY} free videos a day. Try again tomorrow or use credits`,
      );
    }
  }

  /** The same song and settings with some or all presets replaced. */
  retryRender(caller: Caller, id: string, { keep, drop }: RetryRequest): Promise<Render> {
    const asked = hash(JSON.stringify(['retry', id, keep, drop]));
    const repeated = this.#findRepeat(caller, asked);
    if (repeated) return Promise.resolve(repeated);
    const { uploadId, spec, selection, presets, status } = this.getRender(caller.account, id);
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

  getRender(account: Account, id: string): Render {
    const render = this.#store.render(id, account.id);
    if (!render) throw new ServiceError('not_found', 'No such video');
    return render;
  }

  listRenders(account: Account, limit: number): Render[] {
    return this.#store.renders(account.id, limit);
  }

  queuePosition(render: Render): number | null {
    return render.status === 'queued' ? this.#store.queuePosition(render) : null;
  }

  /** A temporary link, or null if there is no video. */
  videoUrl({ id, status, expiresAt }: Render): string | null {
    const now = this.#now();
    if (status !== 'done' || expiresAt === null || expiresAt <= now) return null;
    return this.#storage.downloadUrl(videoKey(id), {
      filename: `projectm-${id.slice(-8)}.mp4`,
      expiresAt: Math.min(expiresAt, now + LINK_MS),
    });
  }

  /** Deletes the file. Videos made from it stay, but can't be retried. */
  async deleteUpload(account: Account, id: string): Promise<void> {
    if (!this.#store.upload(id, account.id)) {
      throw new ServiceError('not_found', 'No such upload, or it has been deleted already');
    }
    this.#store.transaction(() => {
      if (this.#store.isUploadInUse(id)) {
        throw new ServiceError('conflict', 'A video is being made from it. Cancel that first');
      }
      this.#store.markUploadDeleted(id, this.#now());
    });
    await this.#storage.delete(uploadKey(id));
  }

  /**
   * Deletes every file, closes payment pages and makes the key and every sign-in useless. What stays
   * is needed for the limits and the books, and says nothing about who it was. An API key isn't
   * enough for an account with a sign-in: `confirmed` says that its owner just signed in.
   */
  async deleteAccount(account: Account, { confirmed = false } = {}): Promise<void> {
    const { uploads, videos, checkouts } = this.#store.transaction(() => {
      this.#checkOpen(account);
      if (!confirmed && this.#store.signIns(account.id).length > 0) {
        const message =
          'This account has a sign-in, so only its owner can delete it, on the website';
        throw new ServiceError('website_only', message);
      }
      const renders = this.#store.renders(account.id, -1);
      if (renders.some(({ status }) => status === 'rendering')) {
        throw new ServiceError('conflict', 'A video is being rendered. Try again when it is done');
      }
      for (const render of renders) this.#store.cancelRender(render, this.#now());
      return this.#store.closeAccount(account.id, this.#now());
    });
    for (const id of uploads) await this.#storage.delete(uploadKey(id));
    for (const id of videos) await this.#storage.delete(videoKey(id));
    for (const id of checkouts) await this.#closeCheckout(id);
  }

  /**
   * Deletes the video, or cancels it if it is still waiting. The record stays, or deleting would
   * reset the daily limit.
   */
  async deleteVideo(account: Account, id: string): Promise<void> {
    if (this.#store.cancelRender(this.getRender(account, id), this.#now())) return;
    if (this.getRender(account, id).status === 'rendering') {
      throw new ServiceError('conflict', 'It is being rendered. Try again when it is done');
    }
    await this.#storage.delete(videoKey(id));
    this.#store.markVideoDeleted(id);
  }

  /** Deletes what is past its time. */
  async cleanUp(): Promise<void> {
    const now = this.#now();
    this.#store.forgetAddresses(now - DAY_MS);
    this.#store.forgetSessions(now);
    this.#store.forgetCheckouts(now - KEEP_CHECKOUTS_MS);
    this.#store.forgetUnknownPayments(now - KEEP_UNKNOWN_PAYMENTS_MS);
    for (const id of this.#store.expiredRenders(now)) {
      await this.#storage.delete(videoKey(id));
      this.#store.markVideoDeleted(id);
    }
    const created = {
      usedBefore: now - KEEP_UPLOAD_MS,
      unusedBefore: now - KEEP_UNUSED_UPLOAD_MS,
    };
    // A file that is left when this gets interrupted belongs to nothing, so it goes below.
    for (const id of this.#store.deleteStaleUploads(created, now)) {
      await this.#storage.delete(uploadKey(id));
    }
    await this.#storage.deleteLeftovers(
      (key) => this.#store.isFileKnown(key),
      now - KEEP_UNUSED_UPLOAD_MS,
    );
  }
}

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
