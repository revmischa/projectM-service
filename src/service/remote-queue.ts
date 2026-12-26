import { randomUUID } from 'node:crypto';
import { createWriteStream, openAsBlob } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { z } from 'zod';
import type { LogLine } from '../log.ts';
import { renderSpecSchema } from '../render/spec.ts';
import { type DoorbellLogin, loginSchema } from './doorbell.ts';
import type { Progress } from './progress.ts';
import {
  type FailureCode,
  type Job,
  LimitReachedError,
  NoRoomError,
  type Queue,
  RefusedError,
  UnreachableError,
} from './queue.ts';
import { selectionSchema } from './selection.ts';
import { MAX_UPLOAD_BYTES } from './tiers.ts';

/** Goes up when the two sides of `/worker` stop understanding each other. */
export const PROTOCOL = 5;
/** The status for a video that the service has no room for, "Insufficient Storage". */
export const NO_ROOM = 507;
/** For anything but files. */
const ANSWER_MS = 30_000;
const MAX_ANSWER_BYTES = 1024 * 1024;
const FETCH_MS = 60 * 60 * 1000;
/** Also how long the links to files work. */
export const STORE_MS = 6 * 60 * 60 * 1000;

const jobSchema = z.object({
  id: z.string().regex(/^[\w-]+$/),
  uploadId: z.string(),
  spec: renderSpecSchema,
  selection: selectionSchema,
  credits: z.number(),
  attempts: z.number(),
});
const claimedSchema = z.object({
  job: jobSchema.nullable(),
  tookOver: z.boolean(),
  isBusy: z.boolean().optional(),
});
const mineSchema = z.object({ mine: z.boolean() });
const triedSchema = z.union([
  mineSchema,
  z.object({ limit: z.string() }),
  z.object({ noRoom: z.literal(true) }),
]);
const linkSchema = z.object({ url: z.url() });
const transferSchema = z.object({
  id: z.string(),
  partBytes: z.number().int().positive(),
  urls: z.array(z.url()).min(1).max(10_000),
});
const sentSchema = z.object({ isLost: z.boolean().optional() });
const ownersSchema = z.object({ owners: z.array(z.string()) });

export interface RemoteQueueOptions {
  /** Where the service is. */
  url: string;
  token: string;
  /** Which presets this worker has. Both sides have to have the same. */
  presets: string;
  maxUploadBytes?: number;
  /** The one host besides the service that links to files may lead to. */
  filesOrigin?: string;
}

/**
 * The queue of a service on another machine, see `src/api/worker.ts` for the other end. That
 * machine is on the internet, so what it sends is limited like any other input.
 */
export class RemoteQueue implements Queue {
  readonly #options: RemoteQueueOptions;
  /** Asking again after a lost answer is the same try. */
  readonly #tries = new WeakMap<object, string>();
  /** The video that is on its way, and the parts that are there. */
  #sending: Sending | undefined;
  /** How often the video of this render was started over. */
  #restarts = 0;
  #isBusy = false;

  constructor(options: RemoteQueueOptions) {
    this.#options = options;
  }

  /**
   * Whether another worker had a render at the last claim. That may be this one before it was restarted, and
   * nothing tells when its time is up.
   */
  get isBusy(): boolean {
    return this.#isBusy;
  }

  async claim(owner: string) {
    this.#sending = undefined;
    this.#restarts = 0;
    const { presets, url, filesOrigin: files } = this.#options;
    const body = { owner, presets, protocol: PROTOCOL, service: new URL(url).origin, files };
    const { job, tookOver, isBusy = false } = await this.#post('claim', body, claimedSchema);
    this.#isBusy = isBusy;
    return { job: job ?? undefined, tookOver };
  }

  async renew(id: string, owner: string, progress?: Progress) {
    return (await this.#post(`renders/${id}/renew`, { owner, progress }, mineSchema)).mine;
  }

  async startTry(
    id: string,
    owner: string,
    chosen: { presets: string[]; durationSeconds: number },
  ) {
    const tryId = this.#tries.get(chosen) ?? randomUUID();
    this.#tries.set(chosen, tryId);
    const body = { owner, tryId, ...chosen };
    const answer = await this.#post(`renders/${id}/tries`, body, triedSchema);
    if ('limit' in answer) throw new LimitReachedError(answer.limit);
    if ('noRoom' in answer) throw new NoRoomError('The service has no room for this video');
    return answer.mine;
  }

  async finish(id: string, owner: string) {
    return (await this.#post(`renders/${id}/finish`, { owner }, mineSchema)).mine;
  }

  async requeue(id: string, owner: string, options: { countAttempt: boolean }) {
    return (await this.#post(`renders/${id}/requeue`, { owner, ...options }, mineSchema)).mine;
  }

  async fail(id: string, owner: string, code: FailureCode) {
    return (await this.#post(`renders/${id}/fail`, { owner, code }, mineSchema)).mine;
  }

  async activeOwners() {
    return this.#json('owners', {}, ownersSchema).then(({ owners }) => owners);
  }

  /** What it takes to listen for new work. Null if the service can't call. */
  async doorbell(): Promise<DoorbellLogin | null> {
    return (await this.#post('doorbell', {}, z.object({ login: loginSchema.nullable() }))).login;
  }

  /** Not a part of the queue, but it goes the same way. */
  async sendLog(lines: LogLine[]): Promise<void> {
    await this.#post('log', { lines }, z.object({}));
  }

  async fetchUpload({ id }: Job, owner: string, path: string, signal: AbortSignal) {
    const { maxUploadBytes = MAX_UPLOAD_BYTES } = this.#options;
    const { url } = await this.#json(`renders/${id}/upload?owner=${owner}`, { signal }, linkSchema);
    await this.#follow(url, { signal }, FETCH_MS, ({ stream }) =>
      pipeline(atMost(maxUploadBytes, stream), createWriteStream(path)),
    );
  }

  /** Called again after a break, it goes on with the parts that aren't there yet. */
  async storeVideo(id: string, owner: string, path: string, signal: AbortSignal) {
    const { size: bytes } = await stat(path);
    const sending = await this.#transferOf(id, owner, bytes);
    const { transfer, etags } = sending;
    const { partBytes, urls } = transfer;
    if (urls.length !== Math.ceil(bytes / partBytes)) {
      throw new RefusedError('The service wants the video in parts that do not fit it');
    }
    const video = await openAsBlob(path);
    for (const [i, url] of urls.entries()) {
      if (i < etags.length) continue;
      const body = video.slice(i * partBytes, (i + 1) * partBytes);
      const init = { method: 'PUT', body, signal };
      try {
        etags.push(
          await this.#follow(url, init, STORE_MS, async ({ headers }) => headers.get('etag') ?? ''),
        );
      } catch (error) {
        if (error instanceof MissingError && !this.#isOurs(url)) throw this.#startOver();
        sending.needsLinks = error instanceof StaleLinkError;
        throw error;
      }
    }
    const sent = { owner, id: transfer.id, etags };
    if ((await this.#post(`renders/${id}/video/sent`, sent, sentSchema)).isLost) {
      throw this.#startOver();
    }
    this.#sending = undefined;
  }

  /** The next try sends all of it again. Not often, since a video can have many GB. */
  #startOver(): Error {
    this.#sending = undefined;
    const message = 'The parts of the video that were sent are gone';
    if (this.#restarts >= MAX_RESTARTS)
      return new RefusedError(`${message}, and not for the first time`);
    this.#restarts++;
    return new UnreachableError(message);
  }

  #isOurs(link: string): boolean {
    return new URL(link).origin === new URL(this.#options.url).origin;
  }

  async #transferOf(render: string, owner: string, bytes: number): Promise<Sending> {
    const earlier = this.#sending?.render === render ? this.#sending : undefined;
    if (earlier && !earlier.needsLinks) return earlier;
    const body = { owner, bytes, id: earlier?.transfer.id };
    const transfer = await this.#post(`renders/${render}/video`, body, transferSchema);
    const { id, partBytes } = transfer;
    const goesOn = id === earlier?.transfer.id && partBytes === earlier.transfer.partBytes;
    const etags = goesOn ? earlier.etags : [];
    this.#sending = { render, transfer, etags, needsLinks: false };
    return this.#sending;
  }

  /**
   * To a link that the service gave. It may only lead to the service or to the one host in the settings, also if
   * someone else has taken over the service. Only to the service, the token goes along, so that the limits for visitors don't apply.
   */
  #follow<T>(link: string, init: RequestInit, maxMs: number, read: (answer: Answer) => Promise<T>) {
    const url = new URL(link);
    const { token, filesOrigin } = this.#options;
    if (this.#isOurs(link)) {
      return this.#sendTo(url, { ...init, headers: bearer(token) }, maxMs, read, true);
    }
    if (url.origin !== filesOrigin) {
      throw new RefusedError('The service gave a link to a host that is not FILES_URL');
    }
    return this.#sendTo(url, init, maxMs, read, true);
  }

  #post<T extends z.ZodType>(path: string, body: object, schema: T): Promise<z.output<T>> {
    const headers = { 'content-type': 'application/json' };
    return this.#json(path, { method: 'POST', headers, body: JSON.stringify(body) }, schema);
  }

  #json<T extends z.ZodType>(path: string, init: RequestInit, schema: T): Promise<z.output<T>> {
    const headers = { ...init.headers, ...bearer(this.#options.token) };
    const url = new URL(`/v1/back/worker/${path}`, this.#options.url);
    return this.#sendTo(url, { ...init, headers }, ANSWER_MS, async ({ stream }) => {
      const answer = schema.safeParse(JSON.parse(await textOf(stream)));
      if (!answer.success) throw new RefusedError('The service gave an answer we do not know');
      return answer.data;
    });
  }

  /** The time limit includes reading the answer. */
  async #sendTo<T>(
    url: URL,
    init: RequestInit,
    maxMs: number,
    read: (answer: Answer) => Promise<T>,
    isLink = false,
  ): Promise<T> {
    const signals = [AbortSignal.timeout(maxMs), ...(init.signal ? [init.signal] : [])];
    try {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.any(signals),
        // Nothing we ask for gets smaller, and a few bytes could unpack to gigabytes.
        headers: { ...init.headers, 'accept-encoding': 'identity' },
        // The token is for this service and no other, and a link for where it leads.
        redirect: 'error',
      });
      const { status, headers, body } = response;
      if (headers.has('content-encoding')) {
        await body?.cancel();
        throw new RefusedError('The service sent something compressed');
      }
      const stream = body ? Readable.fromWeb(body as ReadableStream) : Readable.from([]);
      if (response.ok) return await read({ stream, headers });
      const message = `The service answered ${status}: ${(await textOf(stream)).slice(0, 500)}`;
      if (status === NO_ROOM) throw new NoRoomError(message);
      if (isLink && STALE.includes(status)) throw new StaleLinkError(message);
      if (isLink && status === 404) throw new MissingError(message);
      const passes = status >= 500 || status === 408 || status === 429;
      throw passes ? new UnreachableError(message) : new RefusedError(message);
    } catch (error) {
      if (error instanceof RefusedError || error instanceof UnreachableError) throw error;
      if (error instanceof NoRoomError) throw error;
      // Our own disk, not the network.
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw error;
      throw new UnreachableError('Could not reach the service', { cause: error });
    }
  }
}

/** How often a video is sent again from the start, after its parts were lost. */
const MAX_RESTARTS = 2;

interface Sending {
  render: string;
  transfer: z.output<typeof transferSchema>;
  etags: string[];
  needsLinks: boolean;
}

/** A link that no longer works, which doesn't say anything about the file. Another one may. */
class StaleLinkError extends UnreachableError {}

/** What a link leads to isn't there. From a bucket, that can be a transfer that it has forgotten. */
class MissingError extends RefusedError {}

/** What says so. S3 has a 400 for a login that ended. */
const STALE = [400, 401, 403];

type Answer = { stream: Readable; headers: Headers };

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** Fails as soon as there is more than that, without keeping it. */
async function* atMost(maxBytes: number, body: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new RefusedError(`The service sent more than ${maxBytes} bytes`);
    yield chunk;
  }
}

async function textOf(body: Readable): Promise<string> {
  return Buffer.concat(await Array.fromAsync(atMost(MAX_ANSWER_BYTES, body))).toString();
}
