import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, copyFile, mkdir, open, readdir, rename, rm, stat, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { ServiceError } from '../service/errors.ts';
import { KEY, type KnownFiles, type Storage, VIDEOS_KEEP_FREE_BYTES } from './storage.ts';

/** Uploads are refused below this, so that rendering and the database keep working. */
const KEEP_FREE_BYTES = 5e9;

const noRoom = () =>
  new ServiceError('busy', 'We have no room for more files right now. Try again later');

export interface LocalStorageOptions {
  dir: string;
  baseUrl: string;
  secret: string;
  keepFreeBytes?: number;
  /** What the videos that are being made may still need. */
  reservedBytes?: () => Promise<number>;
  /** Room on the disk that has `dir`. */
  freeBytes?: () => Promise<number>;
}

export interface SignedRequest {
  method: 'GET' | 'PUT';
  key: string;
  expiresAt: number;
  /** Size in bytes for uploads, file name for downloads. */
  extra: string;
}

const otherSize = (size: number) =>
  new ServiceError('invalid_request', `The file has to have ${size} bytes, as you said before`);

/** How many the clean-up asks about in one question. */
const FILES_AT_ONCE = 1000;

/** Files in a directory, behind signed URLs that work like a bucket's. */
export class LocalStorage implements Storage {
  readonly #dir: string;
  readonly #baseUrl: string;
  readonly #secret: string;
  readonly #keepFreeBytes: number;
  readonly #reservedBytes: () => Promise<number>;
  readonly #freeBytes: () => Promise<number>;
  /** The files that are arriving, how large each gets, and how much of it is here. */
  readonly #receiving = new Map<string, { size: number; bytes: number }>();

  constructor(options: LocalStorageOptions) {
    this.#dir = options.dir;
    this.#baseUrl = options.baseUrl;
    this.#secret = options.secret;
    this.#keepFreeBytes = options.keepFreeBytes ?? KEEP_FREE_BYTES;
    this.#reservedBytes = options.reservedBytes ?? (async () => 0);
    this.#freeBytes =
      options.freeBytes ??
      (async () => {
        await mkdir(this.#dir, { recursive: true });
        const { bavail, bsize } = await statfs(this.#dir);
        return bavail * bsize;
      });
  }

  path(key: string): string {
    if (!KEY.test(key)) throw new Error(`Bad storage key: ${key}`);
    return join(this.#dir, key);
  }

  async uploadUrl(key: string, options: { bytes: number; expiresAt: number }): Promise<string> {
    const { bytes, expiresAt } = options;
    return this.#sign({ method: 'PUT', key, expiresAt, extra: String(bytes) });
  }

  downloadUrl(key: string, options: { filename: string; expiresAt: number }): string {
    const { filename, expiresAt } = options;
    return this.#sign({ method: 'GET', key, expiresAt, extra: filename });
  }

  async sourceUrl(key: string, { expiresAt }: { expiresAt: number }): Promise<string> {
    return this.#sign({ method: 'GET', key, expiresAt, extra: '' });
  }

  async startTransfer(key: string, options: { bytes: number; expiresAt: number }) {
    return { id: '', partBytes: options.bytes, urls: [await this.uploadUrl(key, options)] };
  }

  /** It is in its place as soon as all of it has arrived. */
  async finishTransfer(): Promise<void> {}

  async start(key: string, bytes: number): Promise<Buffer> {
    const file = await open(this.path(key)).catch(() => null);
    if (!file) return Buffer.alloc(0);
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(bytes), 0, bytes, 0);
      return buffer.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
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

  /** Streams a request body of this size to storage. It only becomes visible once complete. */
  async receive(key: string, body: ReadableStream<Uint8Array>, size: number): Promise<void> {
    if (this.#receiving.has(key)) {
      throw new ServiceError('conflict', 'This file is already being uploaded');
    }
    const arriving = { size, bytes: 0 };
    this.#receiving.set(key, arriving);
    try {
      await this.#receive(key, body, arriving);
    } finally {
      this.#receiving.delete(key);
    }
  }

  async #receive(
    key: string,
    body: ReadableStream<Uint8Array>,
    arriving: { size: number; bytes: number },
  ): Promise<void> {
    const path = this.path(key);
    const partial = `${path}.${randomUUID()}.partial`;
    await mkdir(dirname(path), { recursive: true });
    // A video got its room before it was made, and nothing else may take that.
    const isVideo = key.startsWith('videos/');
    const reserved = isVideo ? 0 : await this.#reservedBytes();
    const spare = isVideo ? VIDEOS_KEEP_FREE_BYTES : this.#keepFreeBytes;
    if ((await this.#unpromised()) - reserved < spare) throw noRoom();
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        arriving.bytes += chunk.length;
        done(arriving.bytes > arriving.size ? otherSize(arriving.size) : null, chunk);
      },
      flush(done) {
        done(arriving.bytes === arriving.size ? null : otherSize(arriving.size));
      },
    });
    try {
      await pipeline(Readable.fromWeb(body), limit, createWriteStream(partial));
      await rename(partial, path);
    } catch (error) {
      await rm(partial, { force: true });
      throw (error as NodeJS.ErrnoException).code === 'ENOSPC' ? noRoom() : error;
    }
  }

  /** What is free without what the files that are arriving may still take. */
  async #unpromised(): Promise<number> {
    const free = await this.#freeBytes();
    // After that, so that what was let in meanwhile counts too.
    return [...this.#receiving.values()].reduce(
      (left, { size, bytes }) => left - Math.max(0, size - bytes),
      free,
    );
  }

  /** The size of a file, or how large it gets if it is still arriving. 0 if there is none. */
  async size(key: string): Promise<number> {
    const arriving = this.#receiving.get(key);
    if (arriving) return arriving.size;
    return stat(this.path(key)).then(
      ({ size }) => size,
      () => 0,
    );
  }

  async hasRoom(videoBytes: number): Promise<boolean> {
    return (await this.#unpromised()) - videoBytes >= VIDEOS_KEEP_FREE_BYTES;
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

  async deleteLeftovers(knownOf: KnownFiles, changedBefore: number): Promise<void> {
    for (const folder of ['uploads', 'videos']) {
      const names = await readdir(join(this.#dir, folder)).catch(() => []);
      for (let from = 0; from < names.length; from += FILES_AT_ONCE) {
        const keys = names.slice(from, from + FILES_AT_ONCE).map((name) => `${folder}/${name}`);
        const known = await knownOf(keys);
        for (const key of keys) {
          // An unfinished upload has a longer name, so it is never a known key.
          if (known.has(key)) continue;
          const path = join(this.#dir, key);
          const changed = await stat(path).then(
            (stats) => stats.mtimeMs,
            () => Number.POSITIVE_INFINITY,
          );
          if (changed < changedBefore) await rm(path, { force: true });
        }
      }
    }
  }
}
