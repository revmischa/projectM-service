import { createHmac, timingSafeEqual } from 'node:crypto';
import { KEY } from './storage.ts';

export interface SignedRequest {
  method: 'GET' | 'PUT';
  key: string;
  expiresAt: number;
  /** Size in bytes for uploads, file name for downloads. */
  extra: string;
}

/** Links to files that this service answers itself, and only for a while. */
export class SignedLinks {
  readonly #baseUrl: string;
  readonly #secret: string;
  readonly #path: string;

  /** Links start with `path`, such as /files/. */
  constructor({ baseUrl, secret, path }: { baseUrl: string; secret: string; path: string }) {
    this.#baseUrl = baseUrl;
    this.#secret = secret;
    this.#path = path;
  }

  sign(request: SignedRequest): string {
    const url = new URL(`${this.#path}${request.key}`, this.#baseUrl);
    url.searchParams.set('expires', String(request.expiresAt));
    url.searchParams.set('extra', request.extra);
    url.searchParams.set('signature', this.#signature(request).toString('hex'));
    return url.href;
  }

  /** Checks a request for a link. Returns null if it isn't ours or has expired. */
  verify(method: 'GET' | 'PUT', url: URL, now: number): SignedRequest | null {
    if (!url.pathname.startsWith(this.#path)) return null;
    const key = url.pathname.slice(this.#path.length);
    const expiresAt = Number(url.searchParams.get('expires'));
    const request = { method, key, expiresAt, extra: url.searchParams.get('extra') ?? '' };
    const given = Buffer.from(url.searchParams.get('signature') ?? '', 'hex');
    const expected = this.#signature(request);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    return KEY.test(key) && expiresAt > now ? request : null;
  }

  #signature({ method, key, expiresAt, extra }: SignedRequest): Buffer {
    return createHmac('sha256', this.#secret)
      .update(JSON.stringify([method, key, expiresAt, extra]))
      .digest();
  }
}
