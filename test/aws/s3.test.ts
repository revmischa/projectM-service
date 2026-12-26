import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreateBucketCommand, type S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { S3Storage, s3Client } from '../../src/storage/s3.ts';
import { type StandIn, startStandIn } from './stand-in.ts';

const MB = 1024 ** 2;
const HOUR = 60 * 60 * 1000;
let aws: StandIn;
let client: S3Client;
let bucket: string;
let storage: S3Storage;
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 's3-'));
  aws = await startStandIn();
  client = s3Client({ ...aws.config, forcePathStyle: true });
});
afterAll(async () => {
  client?.destroy();
  await aws?.stop();
  await rm(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  bucket = `test-${randomUUID()}`;
  await client.send(new CreateBucketCommand({ Bucket: bucket }));
  storage = new S3Storage({ client, bucket, downloadUrl: () => '', partBytes: 5 * MB });
});

const inAnHour = () => ({ expiresAt: Date.now() + HOUR });
const put = async (key: string, body: string) => {
  const url = await storage.uploadUrl(key, { bytes: body.length, ...inAnHour() });
  expect((await fetch(url, { method: 'PUT', body })).ok).toBe(true);
};

it('gives links to send a song and to get it', async () => {
  const link = await storage.uploadUrl('uploads/a', { bytes: 4, ...inAnHour() });
  const asked = new URL(link).searchParams;
  expect(asked.get('X-Amz-SignedHeaders')).toBe('content-length;host');
  expect(Number(asked.get('X-Amz-Expires'))).toBeCloseTo(HOUR / 1000, -1);
  // Browsers can't send a checksum of a file that isn't known when the link is made.
  expect(link).not.toContain('checksum');

  expect(await storage.exists('uploads/a')).toBe(false);
  await put('uploads/a', 'song');
  expect(await storage.exists('uploads/a')).toBe(true);
  expect(await storage.size('uploads/a')).toBe(4);
  const source = await fetch(await storage.sourceUrl('uploads/a', inAnHour()));
  expect(await source.text()).toBe('song');
});

it('takes a video in parts, with new links for those that are missing', async () => {
  const key = 'videos/a--b.mp4';
  const video = Buffer.alloc(11 * MB, 'video');
  const size = { bytes: video.length, ...inAnHour() };
  const { id, partBytes, urls } = await storage.startTransfer(key, size);
  expect(urls).toHaveLength(3);
  const later = await storage.startTransfer(key, { ...size, id });
  expect(later).toMatchObject({ id, partBytes });

  const etags: string[] = [];
  for (const [i, url] of [urls[0], ...later.urls.slice(1)].entries()) {
    const body = video.subarray(i * partBytes, (i + 1) * partBytes);
    const answer = await fetch(url ?? '', { method: 'PUT', body });
    etags.push(answer.headers.get('etag') ?? '');
  }
  expect(await storage.exists(key)).toBe(false);
  await expect(storage.finishTransfer(key, id, ['', ...etags.slice(1)])).rejects.toThrow('no etag');
  expect(await storage.finishTransfer(key, id, etags)).toBe(true);
  // The answer to the first one may get lost.
  expect(await storage.finishTransfer(key, id, etags)).toBe(true);
  const path = join(dir, 'video');
  await storage.fetch(key, path);
  expect(video.equals(await readFile(path))).toBe(true);
  // S3 doesn't know this one, and there is no video either.
  expect(await storage.finishTransfer('videos/none.mp4', id, etags)).toBe(false);
  const gone = await storage.startTransfer('videos/none.mp4', { ...size, id });
  const answer = await fetch(gone.urls[0] ?? '', {
    ...{ method: 'PUT', body: video.subarray(0, partBytes) },
  });
  expect(answer.status).toBe(404);
});

it('reads the start of a file', async () => {
  await put('uploads/a', 'song');
  await put('uploads/empty', '');
  const starts = await Promise.all(
    ['uploads/a', 'uploads/empty', 'uploads/none'].map((key) => storage.start(key, 3)),
  );
  expect(starts.map(String)).toEqual(['son', '', '']);
  expect((await storage.start('uploads/a', 8)).toString()).toBe('song');
});

it('stores a file, and deletes it', async () => {
  const path = join(dir, 'stored');
  await writeFile(path, 'a video');
  await storage.store('videos/a.mp4', path);
  expect(await storage.size('videos/a.mp4')).toBe(7);
  await storage.delete('videos/a.mp4');
  await storage.delete('videos/a.mp4');
  expect(await storage.exists('videos/a.mp4')).toBe(false);
  expect(await storage.size('videos/a.mp4')).toBe(0);
});

it('deletes old files that nobody knows', async () => {
  for (const key of ['uploads/a', 'uploads/b', 'videos/a.mp4']) await put(key, key);
  const knownOf = async (keys: string[]) => new Set(keys.filter((key) => key === 'uploads/a'));
  await storage.deleteLeftovers(knownOf, Date.now() - HOUR, 'mine');
  expect(await storage.exists('uploads/b')).toBe(true);
  // To another database, all of them look like leftovers.
  const theirs = storage.deleteLeftovers(async () => new Set(), Date.now() + HOUR, 'another');
  await expect(theirs).rejects.toThrow('belong to another database');
  await storage.deleteLeftovers(knownOf, Date.now() + HOUR, 'mine');
  const left = ['uploads/a', 'uploads/b', 'videos/a.mp4'].map((key) => storage.exists(key));
  expect(await Promise.all(left)).toEqual([true, false, false]);
});

it('refuses a key that is not one of ours', async () => {
  await expect(storage.delete('uploads/../a')).rejects.toThrow('Bad storage key');
});
