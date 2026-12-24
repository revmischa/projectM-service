import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalStorage } from '../../../src/storage/local.ts';

let dir: string;
let storage: LocalStorage;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'storage-'));
  storage = new LocalStorage({
    dir,
    baseUrl: 'http://localhost:1',
    secret: 'secret',
    keepFreeBytes: 0,
  });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const body = (text: string) => new Blob([text]).stream();

describe('LocalStorage', () => {
  it('accepts its own URLs until they expire', () => {
    const url = new URL(storage.uploadUrl('uploads/a', { maxBytes: 5, expiresAt: 100 }));
    expect(storage.verify('PUT', url, 99)).toMatchObject({ key: 'uploads/a', extra: '5' });
    expect(storage.verify('PUT', url, 100)).toBeNull();
    expect(storage.verify('GET', url, 99)).toBeNull();
  });

  it.each([
    ['another file', (url: URL) => (url.pathname = '/files/uploads/b')],
    ['a higher limit', (url: URL) => url.searchParams.set('extra', '500')],
    ['a later expiry', (url: URL) => url.searchParams.set('expires', '1000')],
    ['a short signature', (url: URL) => url.searchParams.set('signature', 'ab')],
    ['no signature', (url: URL) => url.searchParams.delete('signature')],
  ])('refuses a URL changed to %s', (_name, change) => {
    const url = new URL(storage.uploadUrl('uploads/a', { maxBytes: 5, expiresAt: 100 }));
    change(url);
    expect(storage.verify('PUT', url, 50)).toBeNull();
  });

  it('stores uploads and leaves nothing behind when they are too big', async () => {
    await storage.receive('uploads/a', body('12345'), 5);
    expect(await readFile(storage.path('uploads/a'), 'utf8')).toBe('12345');
    await expect(storage.receive('uploads/b', body('123456'), 5)).rejects.toThrow(
      expect.objectContaining({ code: 'upload_too_large' }),
    );
    expect(await readdir(join(dir, 'uploads'))).toEqual(['a']);
  });

  it('takes a file once at a time', async () => {
    const first = storage.receive('uploads/a', body('first'), 5);
    await expect(storage.receive('uploads/a', body('again'), 5)).rejects.toThrow(
      expect.objectContaining({ code: 'conflict' }),
    );
    await first;
    await storage.receive('uploads/a', body('again'), 5);
    expect(await readFile(storage.path('uploads/a'), 'utf8')).toBe('again');
  });

  it('refuses uploads when the disk is nearly full', async () => {
    storage = new LocalStorage({ dir, baseUrl: 'http://x', secret: 's', keepFreeBytes: 1e18 });
    await expect(storage.receive('uploads/a', body('1'), 5)).rejects.toThrow(
      expect.objectContaining({ code: 'busy' }),
    );
    expect(await readdir(join(dir, 'uploads'))).toEqual([]);
  });

  it('counts what uploads in progress may still write', async () => {
    const half = 5e17;
    storage = new LocalStorage({ dir, baseUrl: 'http://x', secret: 's', keepFreeBytes: 0 });
    await expect(storage.receive('uploads/a', body('1'), half)).rejects.toThrow(
      expect.objectContaining({ code: 'busy' }),
    );
    await storage.receive('uploads/a', body('1'), 5);
  });

  it.each(['../etc/passwd', 'uploads/../../x', 'other/a', 'uploads/a/b'])(
    'refuses the key %s',
    (key) => {
      expect(() => storage.path(key)).toThrow('Bad storage key');
    },
  );
});
