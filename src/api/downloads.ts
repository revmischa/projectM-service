import type { Context, MiddlewareHandler } from 'hono';
import { ServiceError } from '../service/errors.ts';
import { isAtLimit, limitsFor } from '../service/network.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/** How often a video can be downloaded in full each day. Playing parts of it counts as parts. */
export const COPIES_PER_DAY = 10;
/** One to watch and one to keep. They only count in total, so a new video always fits in the shares. */
const FIRST_COPIES = 2;
/** Samples need no account, so without a limit of their own they could use up everyone's downloads. */
const SAMPLES_SHARE = 0.2;
/** What is left of each limit is for the page and the API, so that those go on without videos. */
const FILES_SHARE = 0.9;
/** About what the headers of an answer take. */
const HEADER_BYTES = 1000;
/** Called by our own machines and by Stripe. They count, but nothing good comes from refusing them. */
const NOT_LIMITED = /^\/(health$|webhooks\/|worker\/)/;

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
export type DownloadEnv = { Variables: { startDownload?: (file: SentFile) => void } };

/** Counts what is sent. Starts again every day and on a restart. */
export class Downloads {
  readonly #limits: DownloadLimits;
  readonly #now: () => number;
  #day = 0;
  /** What was sent today: in total, as samples, and by video, account and network. */
  #sent = new Map<string, number>();
  /** How much of its first copies each video has used, on any day. */
  readonly #first = new Map<string, number>();

  constructor(limits: Partial<DownloadLimits> = {}, now: () => number = Date.now) {
    this.#limits = { ...NO_LIMITS, ...limits };
    this.#now = now;
  }

  #today(name: string): number {
    const day = Math.floor(this.#now() / DAY_MS);
    if (day !== this.#day) {
      this.#day = day;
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
    if (file && this.#isFirstCopy(file)) return;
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

  add(bytes: number, network: string, file?: SentFile): void {
    const names = ['total'];
    if (file) names.push(file.account === undefined ? 'samples' : `video ${file.key}`);
    if (file && this.#isFirstCopy(file)) {
      this.#first.set(file.key, (this.#first.get(file.key) ?? 0) + bytes);
    } else {
      for (const each of limitsFor(network, 0)) names.push(`network ${each.network}`);
      if (file?.account) names.push(`account ${file.account}`);
    }
    for (const name of names) this.#sent.set(name, this.#today(name) + bytes);
  }

  /** Goes around all routes, so that nothing is sent without being counted. */
  middleware(clientIp: (c: Context) => string): MiddlewareHandler<DownloadEnv> {
    return async (c, next) => {
      const isLimited = !NOT_LIMITED.test(c.req.path);
      const network = isLimited ? clientIp(c) : 'ours';
      let file: SentFile | undefined;
      if (isLimited) this.check(network);
      c.set('startDownload', (asked) => {
        // Asking for its size alone is free.
        if (c.req.method === 'HEAD') return;
        this.check(network, asked);
        file = asked;
      });
      await next();
      this.add(HEADER_BYTES, network);
      if (!c.res.body) return;
      // Counts as the data goes out, so downloads at the same moment share the limit.
      let started = false;
      const counter = new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller) => {
          // What the API answers is one piece. It has done its work, so that always arrives.
          if (started && isLimited) this.check(network, file);
          started = true;
          this.add(chunk.byteLength, network, file);
          controller.enqueue(chunk);
        },
      });
      c.res = new Response(c.res.body.pipeThrough(counter), c.res);
    };
  }
}
