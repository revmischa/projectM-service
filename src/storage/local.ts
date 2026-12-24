import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { ServiceError } from '../service/errors.ts';
import type { Storage } from './storage.ts';

const KEY = /^(uploads|videos)\/[\w-]+(\.mp4)?$/;

export interface SignedRequest {
  method: 'GET' | 'PUT';
  key: string;
  expiresAt: number;
  /** Size limit for uploads, file name for downloads. */
  extra: string;
}

/** Files in a directory, behind signed URLs that work like a bucket's. */
export class LocalStorage implements Storage {
  readonly #dir: string;
  readonly #baseUrl: string;
  readonly #secret: string;

  constructor(options: { dir: string; baseUrl: string; secret: string }) {
    this.#dir = options.dir;
    this.#baseUrl = options.baseUrl;
    this.#secret = options.secret;
  }

  path(key: string): string {
    if (!KEY.test(key)) throw new Error(`Bad storage key: ${key}`);
    return join(this.#dir, key);
  }

  uploadUrl(key: string, options: { maxBytes: number; expiresAt: number }): string {
    const { maxBytes, expiresAt } = options;
    return this.#sign({ method: 'PUT', key, expiresAt, extra: String(maxBytes) });
  }

  downloadUrl(key: string, options: { filename: string; expiresAt: number }): string {
    const { filename, expiresAt } = options;
    return this.#sign({ method: 'GET', key, expiresAt, extra: filename });
  }

  #sign(request: SignedRequest): string {
    const url = new URL(`/files/${request.key}`, this.#baseUrl);
    url.searchParams.set('expires', String(request.expiresAt));
    url.searchParams.set('extra', request.extra);
    url.searchParams.set('signature', this.#signature(request).toString('hex'));
    return url.href;
  }

  #signature({ method, key, expiresAt, extra }: SignedRequest): Buffer {
    return createHmac('sha256', this.#secret)
      .update(JSON.stringify([method, key, expiresAt, extra]))
      .digest();
  }

  /** Checks a request for a signed URL. Returns null if it isn't ours or has expired. */
  verify(method: 'GET' | 'PUT', url: URL, now: number): SignedRequest | null {
    const key = url.pathname.replace(/^\/files\//, '');
    const expiresAt = Number(url.searchParams.get('expires'));
    const request = { method, key, expiresAt, extra: url.searchParams.get('extra') ?? '' };
    const given = Buffer.from(url.searchParams.get('signature') ?? '', 'hex');
    const expected = this.#signature(request);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    return KEY.test(key) && expiresAt > now ? request : null;
  }

  /** Streams a request body to storage. It only becomes visible once complete. */
  async receive(key: string, body: ReadableStream<Uint8Array>, maxBytes: number): Promise<void> {
    const path = this.path(key);
    const partial = `${path}.${randomUUID()}.partial`;
    await mkdir(dirname(path), { recursive: true });
    let bytes = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        if (bytes <= maxBytes) return done(null, chunk);
        done(new ServiceError('upload_too_large', `Files can be up to ${maxBytes} bytes`));
      },
    });
    try {
      await pipeline(Readable.fromWeb(body), limit, createWriteStream(partial));
      await rename(partial, path);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
  }

  async exists(key: string): Promise<boolean> {
    return access(this.path(key)).then(
      () => true,
      () => false,
    );
  }

  async fetch(key: string, path: string): Promise<void> {
    await copyFile(this.path(key), path);
  }

  async store(key: string, path: string): Promise<void> {
    const target = this.path(key);
    await mkdir(dirname(target), { recursive: true });
    await rename(path, target);
  }

  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }
}
