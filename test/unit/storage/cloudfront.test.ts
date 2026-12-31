import { createVerify, generateKeyPairSync } from 'node:crypto';
import { expect, it } from 'vitest';
import { cloudFrontLinks, cloudFrontUploads } from '../../../src/storage/cloudfront.ts';

it('signs a link to one file, with its name and an end', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const links = cloudFrontLinks({
    url: 'https://videos.example',
    keyPairId: 'K123',
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  });
  const link = links('videos/a--b.mp4', { filename: 'My song.mp4', expiresAt: 1_800_000_000_000 });
  const url = new URL(link);
  expect(url.origin + url.pathname).toBe('https://videos.example/videos/a--b.mp4');
  expect(link).toContain('My%20song.mp4');
  const name = url.searchParams.get('response-content-disposition');
  expect(name).toBe('inline; filename="My song.mp4"');
  const saved = new URL(
    links('videos/a.mp4', { filename: 'a.mp4', expiresAt: 1_800_000_000_000, isSaved: true }),
  );
  expect(saved.searchParams.get('response-content-disposition')).toMatch(/^attachment; /);
  expect(url.searchParams.get('Expires')).toBe('1800000000');
  expect(url.searchParams.get('Key-Pair-Id')).toBe('K123');

  // What CloudFront checks: the link up to its own parameters, and the end.
  const Resource = link.slice(0, link.search(/[?&]Expires=/));
  const Condition = { DateLessThan: { 'AWS:EpochTime': 1_800_000_000 } };
  const policy = JSON.stringify({ Statement: [{ Resource, Condition }] });
  const letters: Record<string, string> = { '-': '+', _: '=', '~': '/' };
  const signature = (url.searchParams.get('Signature') ?? '').replace(
    /[-_~]/g,
    (c) => letters[c] ?? c,
  );
  expect(createVerify('RSA-SHA1').update(policy).verify(publicKey, signature, 'base64')).toBe(true);
});

it('signs a link to send one file, with its size and an end', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const linkTo = cloudFrontUploads({
    ...{ url: 'https://site.example', keyPairId: 'K123' },
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  });
  const link = await linkTo('uploads/upl_a', { bytes: 4, expiresAt: 1_800_000_000_000 });
  const Resource = 'https://site.example/videos/upload/upl_a?bytes=4';
  expect(link.startsWith(`${Resource}&Expires=1800000000&`)).toBe(true);
  const Condition = { DateLessThan: { 'AWS:EpochTime': 1_800_000_000 } };
  const policy = JSON.stringify({ Statement: [{ Resource, Condition }] });
  const signature = (new URL(link).searchParams.get('Signature') ?? '')
    .replaceAll('-', '+')
    .replaceAll('_', '=')
    .replaceAll('~', '/');
  expect(createVerify('RSA-SHA1').update(policy).verify(publicKey, signature, 'base64')).toBe(true);
  for (const key of ['videos/a.mp4', 'uploads/', 'uploads/../a', 'database-name']) {
    await expect(linkTo(key, { bytes: 4, expiresAt: 0 })).rejects.toThrow('Bad key');
  }
});
