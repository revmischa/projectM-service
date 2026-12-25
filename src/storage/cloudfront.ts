import { getSignedUrl } from '@aws-sdk/cloudfront-signer';
import type { Storage } from './storage.ts';

export interface CloudFrontOptions {
  /** Where the bucket's files are, such as https://videos.example. */
  url: string;
  keyPairId: string;
  /** In PEM. CloudFront has the public one. */
  privateKey: string;
}

/**
 * Links to files in a bucket behind CloudFront. It has to pass `response-content-disposition` on to S3,
 * which then sends the name of the file.
 */
export function cloudFrontLinks(options: CloudFrontOptions): Storage['downloadUrl'] {
  const { url: base, keyPairId, privateKey } = options;
  return (key, { filename, expiresAt }) => {
    // Not with a + for each space, which not everyone who checks a signature reads the same way.
    const disposition = encodeURIComponent(`inline; filename="${filename}"`);
    const url = new URL(`${key}?response-content-disposition=${disposition}`, base);
    const dateLessThan = new Date(expiresAt).toISOString();
    return getSignedUrl({ url: url.href, keyPairId, privateKey, dateLessThan });
  };
}
