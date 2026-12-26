import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SECURITY_HEADERS, securityHeaders } from '../../../infra/headers.ts';
import { customerBucketName, fileOriginsOf } from '../../../infra/stage.ts';
import { createApp } from '../../../src/api/app.ts';
import { s3Client } from '../../../src/storage/s3.ts';
import { harness } from '../service/harness.ts';

let h: Awaited<ReturnType<typeof harness>>;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

/** Of the service, for a page that sends songs to these. */
async function headersOf(fileOrigins: string[]) {
  const app = createApp({
    ...{ service: h.service, signIn: h.signIn, clientIp: () => '', log: () => {} },
    fileOrigins,
  });
  const { headers } = await app.request('/v1/preset-categories');
  // These are different for each answer.
  const varies = ['content-type', 'cache-control', 'x-request-id'];
  return Object.fromEntries([...headers].filter(([name]) => !varies.includes(name)));
}

it('are the ones that the service sends', async () => {
  expect(await headersOf([])).toEqual(SECURITY_HEADERS);
  const origins = ['https://songs.example', 'https://videos.example'];
  expect(await headersOf(origins)).toEqual(securityHeaders(origins));
});

it('let the page send songs to where the links of S3 lead, once a stage takes any', async () => {
  const place = { account: '111122223333', region: 'us-west-2' };
  expect(fileOriginsOf('prod', place)).toEqual([]);
  const credentials = { accessKeyId: 'ID', secretAccessKey: 'secret' };
  const client = s3Client({ region: place.region, credentials });
  const Bucket = customerBucketName('dev', place);
  const link = await getSignedUrl(client, new PutObjectCommand({ Bucket, Key: 'uploads/a' }));
  expect(fileOriginsOf('dev', place)).toEqual([new URL(link).origin]);
});
