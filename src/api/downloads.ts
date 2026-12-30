import type { Context, MiddlewareHandler } from 'hono';
import { ServiceError } from '../service/errors.ts';
import { isAtLimit, limitsFor } from '../service/network.ts';
import type { Store } from '../service/store.ts';
import { Counts } from './client.ts';
import { HangUp, type RequestEnv } from './requests.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/** How often a video can be downloaded in full each day. Playing parts of it counts as parts. */
export const COPIES_PER_DAY = 10;
/** One to watch and one to keep. They only count in total, so a new video always fits in the shares. */
const FIRST_COPIES = 2;
/** What the first copies of one account or address may take of the total, or a few long videos could use up a day. */
const FIRST_SHARE = 0.4;
/** Samples need no account, so without a limit of their own they could use up everyone's downloads. */
const SAMPLES_SHARE = 0.2;
/** What is left of each limit is for the page and the API, so that those go on without videos. */
const FILES_SHARE = 0.9;
/** A player asks for many parts of a video, and goes back to the first link for some. That is one download. */
const ONE_DOWNLOAD_MS = 15 * 60 * 1000;
/** With less left of that, it counts as another one. */
const LEAST_LEFT_MS = 60 * 1000;
/** About what the headers of an answer take. */
const HEADER_BYTES = 1000;
/** What one address gets in refusals each day, which is 1000 of them. */
const REFUSED_BYTES = 1e6;

/** In bytes a day. */
export interface DownloadLimits {
  /** Everything we send. */
  total: number;
  /** The videos of one account, whoever downloads them. */
  perAccount: number;
  /** What goes to one address. The network around it may have more, see `limitsFor`. */
  perNetwork: number;
}

const NO_LIMITS: DownloadLimits = {
  ...{ total: Number.POSITIVE_INFINITY, perAccount: Number.POSITIVE_INFINITY },
  perNetwork: Number.POSITIVE_INFINITY,
};

/** A video or a sample. */
export interface SentFile {
  key: string;
  size: number;
  /** Whose video it is. Samples are nobody's. */
  account?: string | undefined;
}

/** Whoever answers with a video or a sample calls this first. Throws if it can't be sent now. */
export type DownloadEnv = RequestEnv & {
  Variables: {
    startDownload?: (file: SentFile) => void;
    /** For a video that someone else sends. Counts all of it, and returns until when they may send it. */
    countDownload: (file: SentFile) => Promise<number>;
    /** Throws if `countDownload` would, and counts nothing. */
    checkDownload: (file: SentFile) => Promise<void>;
  };
};

/** Where all copies of the service count, for videos that someone else sends. `Store` has it. */
export type SharedCounts = Pick<Store, 'changeDownloads'>;

/** Longer than any video is kept. */
const KEEP_FIRST_MS = 40 * DAY_MS;

/** Counts what is sent. Starts again every day, and on a restart except for the total and what is shared. */
export class Downloads {
  readonly #limits: DownloadLimits;
  readonly #now: () => number;
  #day = 0;
  /** What of the total has been saved. */
  #saved = 0;
  #saving: Promise<unknown> = Promise.resolve();
  /** What was sent today: in total, as samples, and by video, account and network. */
  readonly #sent = new Counts();
  /** How much of its first copies each video has used, on any day. */
  readonly #first = new Counts();
  /** Until when a download that was counted as a whole goes on, by address and video. */
  readonly #going = new Counts();

  readonly #shared: SharedCounts | undefined;

  constructor(
    limits: Partial<DownloadLimits> = {},
    now: () => number = Date.now,
    shared?: SharedCounts,
  ) {
    this.#limits = { ...NO_LIMITS, ...limits };
    this.#now = now;
    this.#shared = shared;
  }

  #today(name: string): number {
    const day = Math.floor(this.#now() / DAY_MS);
    if (day !== this.#day) {
      this.#day = day;
      this.#saved = 0;
      this.#sent.clear();
    }
    return this.#sent.get(name) ?? 0;
  }

  #isFirstCopy({ key, size, account }: SentFile): boolean {
    return account !== undefined && (this.#first.get(key) ?? 0) < size * FIRST_COPIES;
  }

  /** Throws if this network, the owner of this file, or everyone together is at the limit. */
  check(network: string, file?: SentFile): void {
    const { total, perAccount, perNetwork } = this.#limits;
    const share = file ? FILES_SHARE : 1;
    const isSample = file && file.account === undefined;
    if (
      this.#today('total') >= total * share ||
      (isSample && this.#today('samples') >= total * SAMPLES_SHARE)
    ) {
      throw new ServiceError('busy', 'We have sent all we can today. Try again tomorrow');
    }
    if (file && !isSample && this.#today(`video ${file.key}`) >= file.size * COPIES_PER_DAY) {
      const message = `A video can be downloaded ${COPIES_PER_DAY} times a day. Try again tomorrow`;
      throw new ServiceError('rate_limited', message);
    }
    if (file && this.#isFirstCopy(file)) {
      this.#checkFirst(network, file, 0);
      return;
    }
    if (file?.account && this.#today(`account ${file.account}`) >= perAccount) {
      const message = 'Your videos were downloaded as often as we can today. Try again tomorrow';
      throw new ServiceError('rate_limited', message);
    }
    const sentTo = (each: string) => this.#today(`network ${each}`);
    if (isAtLimit(network, perNetwork * share, sentTo)) {
      const message = 'Too many downloads from this address today. Try again tomorrow';
      throw new ServiceError('rate_limited', message);
    }
  }

  /** Throws if this account or network has had its share of new videos, or would with this many bytes more. */
  #checkFirst(network: string, { account }: SentFile, bytes: number): void {
    const { total } = this.#limits;
    const isOver = (name: string, most: number) => {
      const had = this.#today(`first ${name}`);
      // The first one always goes, or a small total would never send a long video.
      return had >= most || (had > 0 && had + bytes > most);
    };
    const networks = limitsFor(network, total * FIRST_SHARE);
    if (
      isOver(`of ${account}`, total * FIRST_SHARE) ||
      networks.some((each) => isOver(each.network, each.limit))
    ) {
      const message =
        'You have downloaded as many new videos as we can send today. Try again tomorrow';
      throw new ServiceError('rate_limited', message);
    }
  }

  /** The same for a whole request. After many refusals it isn't answered at all. */
  #checkRequest(network: string): void {
    try {
      this.check(network);
    } catch (error) {
      const refused = (each: string) => this.#today(`refused ${each}`);
      if (isAtLimit(network, REFUSED_BYTES, refused)) throw new HangUp();
      for (const each of limitsFor(network, 0)) {
        this.#sent.set(`refused ${each.network}`, refused(each.network) + HEADER_BYTES);
      }
      // The few words that say why are included in that.
      this.add(HEADER_BYTES, network);
      throw error;
    }
  }

  add(bytes: number, network: string, file?: SentFile): void {
    const isSample = file !== undefined && file.account === undefined;
    // Always sets these two, so that they are never the oldest ones and forgotten.
    this.#sent.set('total', this.#today('total') + bytes);
    this.#sent.set('samples', this.#today('samples') + (isSample ? bytes : 0));
    const names = file && !isSample ? [`video ${file.key}`] : [];
    const networks = limitsFor(network, 0).map((each) => each.network);
    if (file && this.#isFirstCopy(file)) {
      this.#first.set(file.key, (this.#first.get(file.key) ?? 0) + bytes);
      names.push(`first of ${file.account}`, ...networks.map((each) => `first ${each}`));
    } else {
      names.push(...networks.map((each) => `network ${each}`));
      if (file?.account) names.push(`account ${file.account}`);
    }
    for (const name of names) this.#sent.set(name, this.#today(name) + bytes);
  }

  /** Counts a whole video for a network, unless it has just done that. Returns until when that is good for. */
  addWhole(network: string, file: SentFile): number {
    const goesOnUntil = this.#checkWhole(network, file);
    if (goesOnUntil !== null) return goesOnUntil;
    const until = this.#now() + ONE_DOWNLOAD_MS;
    this.add(file.size, network, file);
    this.#going.set(`${network} ${file.key}`, until);
    return until;
  }

  /** Throws if there is no room for it. Returns until when it was counted already, or null if it wasn't. */
  #checkWhole(network: string, file: SentFile): number | null {
    const until = this.#going.get(`${network} ${file.key}`) ?? 0;
    if (until - this.#now() >= LEAST_LEFT_MS) return until;
    this.check(network, file);
    // It can't be cut off later, when a limit is reached.
    if (this.#isFirstCopy(file)) this.#checkFirst(network, file, file.size);
    if (this.#today('total') + file.size > this.#limits.total * FILES_SHARE) {
      throw new ServiceError(
        'busy',
        'We have no room to send a video this large today. Try again tomorrow',
      );
    }
    return null;
  }

  /** Counts it together with all other copies of the service, if they share. */
  async countWhole(network: string, file: SentFile): Promise<number> {
    if (!this.#shared) return this.addWhole(network, file);
    return this.#addWholeShared(this.#shared, network, file);
  }

  /** Throws if `countWhole` would. */
  async checkWhole(network: string, file: SentFile): Promise<void> {
    if (this.#shared) await this.#addWholeShared(this.#shared, network, file, { isCounted: false });
    else this.#checkWhole(network, file);
  }

  /** The same with what all copies have counted. They take turns, so together they can't go over a limit. */
  async #addWholeShared(
    shared: SharedCounts,
    network: string,
    file: SentFile,
    { isCounted = true } = {},
  ): Promise<number> {
    const now = this.#now();
    const day = Math.floor(now / DAY_MS);
    const networks = limitsFor(network, 0).map((each) => each.network);
    const counts = [
      ...[
        ...[`video ${file.key}`, `account ${file.account}`, `first of ${file.account}`],
        ...networks.flatMap((each) => [`network ${each}`, `first ${each}`]),
      ].map((name) => ({ of: '#sent' as const, name, until: (day + 1) * DAY_MS })),
      { of: '#first' as const, name: file.key, until: now + KEEP_FIRST_MS },
      { of: '#going' as const, name: `${network} ${file.key}`, until: now + ONE_DOWNLOAD_MS },
    ].map((count) => ({ ...count, saved: `${count.of.slice(1)} ${count.name}` }));
    const names = counts.map(({ saved }) => saved);
    return shared.changeDownloads({ names, day, now }, (known, sent) => {
      const all = new Downloads(this.#limits, () => now);
      const mapOf = { '#sent': all.#sent, '#first': all.#first, '#going': all.#going };
      all.#today('total');
      all.#sent.set('total', sent);
      for (const { of, name, saved } of counts) {
        const amount = known.get(saved);
        if (amount !== undefined) mapOf[of].set(name, amount);
      }
      const result = all.addWhole(network, file);
      if (!isCounted) return { result, changed: [], bytes: 0 };
      const changed = counts.flatMap(({ of, name, until, saved }) => {
        const amount = mapOf[of].get(name);
        return amount === undefined || amount === known.get(saved)
          ? []
          : [{ name: saved, amount, until }];
      });
      return { result, changed, bytes: all.#today('total') - sent };
    });
  }

  /**
   * Keeps the day's total elsewhere. `addSent` adds to what was sent on a day, also by another copy
   * or before a restart, and returns the sum.
   */
  save(addSent: (day: number, bytes: number) => Promise<number>): Promise<void> {
    // One at a time, or two would save the same bytes.
    const saving = this.#saving.then(async () => {
      const total = this.#today('total');
      const day = this.#day;
      const sum = await addSent(day, total - this.#saved);
      // More may have been sent meanwhile, or a new day begun.
      const now = this.#today('total');
      if (this.#day !== day) return;
      this.#sent.set('total', sum + now - total);
      this.#saved = sum;
    });
    this.#saving = saving.catch(() => {});
    return saving;
  }

  /** Goes around all routes, so that nothing is sent without being counted. */
  middleware(clientIp: (c: Context) => string): MiddlewareHandler<DownloadEnv> {
    return async (c, next) => {
      const caller = clientIp(c);
      const isLimited = () => !c.get('isExempt');
      const network = () => (isLimited() ? caller : 'ours');
      // Whether one is about a payment is only known after reading it.
      const isWebhook = c.req.path.startsWith('/v1/back/webhooks/');
      if (!isWebhook && isLimited()) this.#checkRequest(caller);
      let file: SentFile | undefined;
      c.set('startDownload', (asked) => {
        const isAsking = c.req.method === 'HEAD';
        if (!isAsking || asked.account !== undefined) this.check(caller, asked);
        // That alone is free, and the page finds out this way why a video doesn't play.
        if (isAsking) return;
        file = asked;
      });
      c.set('countDownload', (asked) => this.countWhole(caller, asked));
      c.set('checkDownload', (asked) => this.checkWhole(caller, asked));
      await next();
      if (isWebhook && isLimited()) this.#checkRequest(caller);
      this.add(HEADER_BYTES, network());
      if (!c.res.body) return;
      // Counts as the data goes out, so downloads at the same moment share the limit.
      let started = false;
      const counter = new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller) => {
          // What the API answers is one piece. It has done its work, so that always arrives.
          if (started && isLimited()) this.check(caller, file);
          started = true;
          this.add(chunk.byteLength, network(), file);
          controller.enqueue(chunk);
        },
      });
      c.res = new Response(c.res.body.pipeThrough(counter), c.res);
    };
  }
}
