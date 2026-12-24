import { createWriteStream, openAsBlob } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { z } from 'zod';
import { renderSpecSchema } from '../render/spec.ts';
import { type Job, LimitReachedError, type Queue } from './queue.ts';
import { selectionSchema } from './selection.ts';
import type { RenderFailure } from './store.ts';

/** For anything but files, which may take as long as they need. */
const ANSWER_MS = 30_000;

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
const triedSchema = z.union([mineSchema, z.object({ limit: z.string() })]);
const ownersSchema = z.object({ owners: z.array(z.string()) });

export interface RemoteQueueOptions {
  /** Where the service is. */
  url: string;
  token: string;
  /** Which presets this worker has. Both sides have to have the same. */
  presets: string;
}

/** The queue of a service on another machine, see `src/api/worker.ts` for the other end. */
export class RemoteQueue implements Queue {
  readonly #options: RemoteQueueOptions;

  constructor(options: RemoteQueueOptions) {
    this.#options = options;
  }

  async claim(owner: string) {
    const { presets } = this.#options;
    const { job, tookOver } = await this.#post('claim', { owner, presets }, claimedSchema);
    return { job: job ?? undefined, tookOver };
  }

  async renew(id: string, owner: string) {
    return (await this.#post(`renders/${id}/renew`, { owner }, mineSchema)).mine;
  }

  async startTry(
    id: string,
    owner: string,
    chosen: { presets: string[]; durationSeconds: number },
  ) {
    const answer = await this.#post(`renders/${id}/tries`, { owner, ...chosen }, triedSchema);
    if ('limit' in answer) throw new LimitReachedError(answer.limit);
    return answer.mine;
  }

  async finish(id: string, owner: string) {
    return (await this.#post(`renders/${id}/finish`, { owner }, mineSchema)).mine;
  }

  async requeue(id: string, owner: string, options: { countAttempt: boolean }) {
    return (await this.#post(`renders/${id}/requeue`, { owner, ...options }, mineSchema)).mine;
  }

  async fail(id: string, owner: string, failure: RenderFailure) {
    return (await this.#post(`renders/${id}/fail`, { owner, failure }, mineSchema)).mine;
  }

  async activeOwners() {
    const signal = AbortSignal.timeout(ANSWER_MS);
    return ownersSchema.parse(await (await this.#send('owners', { signal })).json()).owners;
  }

  async fetchUpload({ id }: Job, owner: string, path: string) {
    const { body } = await this.#send(`renders/${id}/upload?owner=${owner}`, {});
    if (!body) throw new Error('The upload is empty');
    await pipeline(Readable.fromWeb(body as ReadableStream), createWriteStream(path));
  }

  async storeVideo(id: string, owner: string, path: string) {
    const body = await openAsBlob(path);
    await this.#send(`renders/${id}/video?owner=${owner}`, { method: 'PUT', body });
  }

  async #post<T extends z.ZodType>(path: string, body: object, schema: T): Promise<z.output<T>> {
    const response = await this.#send(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    return schema.parse(await response.json());
  }

  async #send(path: string, init: RequestInit): Promise<Response> {
    const { url, token } = this.#options;
    const response = await fetch(new URL(`/worker/${path}`, url), {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${token}` },
      // The token is for this service and no other.
      redirect: 'error',
    });
    if (!response.ok) {
      const text = (await response.text()).slice(0, 500);
      throw new Error(`The service answered ${response.status}: ${text}`);
    }
    return response;
  }
}
