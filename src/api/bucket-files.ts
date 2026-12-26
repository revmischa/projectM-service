import { Hono } from 'hono';
import { ServiceError } from '../service/errors.ts';
import type { SignedLinks } from '../storage/links.ts';
import type { Storage } from '../storage/storage.ts';
import type { DownloadEnv } from './downloads.ts';
import { isSaved } from './files.ts';

/** The rule for `/v1/*` brings requests for these to the service. */
export const BUCKET_FILES = '/v1/files/';

export interface BucketFileOptions {
  links: SignedLinks;
  /** A link to CloudFront. */
  downloadUrl: Storage['downloadUrl'];
  size: (key: string) => Promise<number>;
  /** The account that a video belongs to. */
  ownerOf: (key: string) => Promise<string | undefined>;
  /** Shares what was counted with other copies, and learns what they sent. For when no timer does. */
  saveCounted?: () => Promise<void>;
  now?: () => number;
}

/**
 * Sends whoever opens the link of a video on to CloudFront. What goes out there isn't seen here, so the whole
 * video counts at this point, and the link it leads to only works for a few minutes.
 */
export function bucketFileRoutes(options: BucketFileOptions) {
  const { links, downloadUrl, size, ownerOf, saveCounted, now = Date.now } = options;
  return new Hono<DownloadEnv>().get(`${BUCKET_FILES}videos/*`, async (c) => {
    const request = links.verify('GET', new URL(c.req.url), now());
    if (!request) {
      throw new ServiceError('unauthorized', 'This link is not valid or has expired');
    }
    const { key, extra: filename } = request;
    const account = await ownerOf(key);
    const bytes = account ? await size(key) : 0;
    if (!bytes) throw new ServiceError('not_found', 'No such file');
    const headers = { 'cache-control': 'no-store' };
    // Its size is free, so that must not lead to the file.
    if (c.req.method === 'HEAD') {
      const about = { 'content-type': 'video/mp4', 'content-length': String(bytes) };
      return new Response(null, { headers: { ...headers, ...about } });
    }
    // Before, to know the total of all copies. After, so that they know of this one.
    await saveCounted?.();
    const expiresAt = c.get('countDownload')({ key, size: bytes, account });
    await saveCounted?.();
    const location = downloadUrl(key, { filename, expiresAt, isSaved: isSaved(c) });
    return new Response(null, { status: 302, headers: { ...headers, location } });
  });
}
