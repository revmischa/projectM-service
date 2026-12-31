import { getSignedUrl } from '@aws-sdk/cloudfront-signer';
import { dispositionOf, KEY, type Storage } from './storage.ts';

export interface CloudFrontOptions {
  /** Where the bucket's files are, such as https://videos.example. */
  url: string;
  keyPairId: string;
  /** In PEM. CloudFront has the public one. */
  privateKey: string;
}

/**
 * Links to files in a bucket behind CloudFront. The signature covers `response-content-disposition`, but CloudFront
 * doesn't pass that on to S3. A function there puts it into the answer, see `infra/edge/name.js`.
 */
export function cloudFrontLinks(settings: CloudFrontOptions): Storage['downloadUrl'] {
  const { url: base, keyPairId, privateKey } = settings;
  return (key, options) => {
    // Not with a + for each space, which not everyone who checks a signature reads the same way.
    const disposition = encodeURIComponent(dispositionOf(options));
    const url = new URL(`${key}?response-content-disposition=${disposition}`, base);
    const dateLessThan = new Date(options.expiresAt).toISOString();
    return getSignedUrl({ url: url.href, keyPairId, privateKey, dateLessThan });
  };
}

/**
 * Links to send a song. They are below `/videos/`, so that the same rule of CloudFront is for both. The signature covers
 * the size, and `infra/edge/customer.js` lets nothing through that has another.
 */
export function cloudFrontUploads(settings: CloudFrontOptions): Storage['uploadUrl'] {
  const { url: base, keyPairId, privateKey } = settings;
  return async (key, { bytes, expiresAt }) => {
    const [, id] = /^uploads\/(.+)$/.exec(key) ?? [];
    if (!id || !KEY.test(key)) throw new Error(`Bad key for an upload: ${key}`);
    const { href: url } = new URL(`videos/upload/${id}?bytes=${bytes}`, base);
    const dateLessThan = new Date(expiresAt).toISOString();
    return getSignedUrl({ url, keyPairId, privateKey, dateLessThan });
  };
}
