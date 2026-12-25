import { randomUUID } from 'node:crypto';
import { createWriteStream, openAsBlob } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { z } from 'zod';
import type { LogLine } from '../log.ts';
import { renderSpecSchema } from '../render/spec.ts';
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
export const PROTOCOL = 4;
/** The status for a video that the service has no room for, "Insufficient Storage". */
export const NO_ROOM = 507;
/** For anything but files. */
const ANSWER_MS = 30_000;
const MAX_ANSWER_BYTES = 1024 * 1024;
const FETCH_MS = 60 * 60 * 1000;
const STORE_MS = 6 * 60 * 60 * 1000;

const jobSchema = z.object({
  id: z.string().regex(/^[\w-]+$/),
  uploadId: z.string(),
  spec: renderSpecSchema,
  selection: selectionSchema,
  credits: z.number(),
  attempts: z.number(),
});
const claimedSchema = z.object({ job: jobSchema.nullable(), tookOver: z.boolean() });
const mineSchema = z.object({ mine: z.boolean() });
const triedSchema = z.union([
  mineSchema,
  z.object({ limit: z.string() }),
  z.object({ noRoom: z.literal(true) }),
]);
const ownersSchema = z.object({ owners: z.array(z.string()) });

export interface RemoteQueueOptions {
  /** Where the service is. */
  url: string;
  token: string;
  /** Which presets this worker has. Both sides have to have the same. */
  presets: string;
  maxUploadBytes?: number;
}

/**
 * The queue of a service on another machine, see `src/api/worker.ts` for the other end. That
 * machine is on the internet, so what it sends is limited like any other input.
 */
export class RemoteQueue implements Queue {
  readonly #options: RemoteQueueOptions;
  /** Asking again after a lost answer is the same try. */
  readonly #tries = new WeakMap<object, string>();

  constructor(options: RemoteQueueOptions) {
    this.#options = options;
  }

  async claim(owner: string) {
    const { presets } = this.#options;
    const body = { owner, presets, protocol: PROTOCOL };
    const { job, tookOver } = await this.#post('claim', body, claimedSchema);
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

  /** Not a part of the queue, but it goes the same way. */
  async sendLog(lines: LogLine[]): Promise<void> {
    await this.#post('log', { lines }, z.object({}));
  }

  async fetchUpload({ id }: Job, owner: string, path: string, signal: AbortSignal) {
    const { maxUploadBytes = MAX_UPLOAD_BYTES } = this.#options;
    await this.#send(`renders/${id}/upload?owner=${owner}`, { signal }, FETCH_MS, (body) =>
      pipeline(atMost(maxUploadBytes, body), createWriteStream(path)),
    );
  }

  async storeVideo(id: string, owner: string, path: string, signal: AbortSignal) {
    const init = { method: 'PUT', body: await openAsBlob(path), signal };
    await this.#send(`renders/${id}/video?owner=${owner}`, init, STORE_MS, async () => {});
  }

  #post<T extends z.ZodType>(path: string, body: object, schema: T): Promise<z.output<T>> {
    const headers = { 'content-type': 'application/json' };
    return this.#json(path, { method: 'POST', headers, body: JSON.stringify(body) }, schema);
  }

  #json<T extends z.ZodType>(path: string, init: RequestInit, schema: T): Promise<z.output<T>> {
    return this.#send(path, init, ANSWER_MS, async (body) => {
      const answer = schema.safeParse(JSON.parse(await textOf(body)));
      if (!answer.success) throw new RefusedError('The service gave an answer we do not know');
      return answer.data;
    });
  }

  /** The time limit includes reading the answer. */
  async #send<T>(
    path: string,
    init: RequestInit,
    maxMs: number,
    read: (body: Readable) => Promise<T>,
  ): Promise<T> {
    const { url, token } = this.#options;
    const signals = [AbortSignal.timeout(maxMs), ...(init.signal ? [init.signal] : [])];
    try {
      const response = await fetch(new URL(`/worker/${path}`, url), {
        ...init,
        signal: AbortSignal.any(signals),
        // Nothing we ask for gets smaller, and a few bytes could unpack to gigabytes.
        headers: {
          ...init.headers,
          authorization: `Bearer ${token}`,
          'accept-encoding': 'identity',
        },
        // The token is for this service and no other.
        redirect: 'error',
      });
      const { status, headers, body } = response;
      if (headers.has('content-encoding')) {
        await body?.cancel();
        throw new RefusedError('The service sent something compressed');
      }
      const stream = body ? Readable.fromWeb(body as ReadableStream) : Readable.from([]);
      if (response.ok) return await read(stream);
      const message = `The service answered ${status}: ${(await textOf(stream)).slice(0, 500)}`;
      if (status === NO_ROOM) throw new NoRoomError(message);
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
