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
  it('accepts its own URLs until they expire', async () => {
    const url = new URL(await storage.uploadUrl('uploads/a', { bytes: 5, expiresAt: 100 }));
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
  ])('refuses a URL changed to %s', async (_name, change) => {
    const url = new URL(await storage.uploadUrl('uploads/a', { bytes: 5, expiresAt: 100 }));
    change(url);
    expect(storage.verify('PUT', url, 50)).toBeNull();
  });

  it('stores uploads and leaves nothing behind when they have another size', async () => {
    await storage.receive('uploads/a', body('12345'), 5);
    expect(await readFile(storage.path('uploads/a'), 'utf8')).toBe('12345');
    for (const other of ['123456', '1234', '']) {
      await expect(storage.receive('uploads/b', body(other), 5)).rejects.toThrow(
        expect.objectContaining({ code: 'invalid_request' }),
      );
    }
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
    await storage.receive('uploads/a', body('1'), 1);
  });

  describe('with little room', () => {
    const GB = 1e9;
    const disk = { free: 0, reserved: 0 };
    beforeEach(() => {
      Object.assign(disk, { free: 6 * GB, reserved: 0 });
      storage = new LocalStorage({
        ...{ dir, baseUrl: 'http://x', secret: 's' },
        freeBytes: async () => disk.free,
        reservedBytes: async () => disk.reserved,
      });
    });
    const refused = expect.objectContaining({ code: 'busy' });

    it('leaves what the videos that are being made need', async () => {
      await storage.receive('uploads/a', body('1'), 1);
      disk.reserved = 1.5 * GB;
      await expect(storage.receive('uploads/b', body('1'), 1)).rejects.toThrow(refused);
      await storage.receive('videos/b.mp4', body('1'), 1);
    });

    it('takes a video only if all of it fits', async () => {
      await expect(storage.receive('videos/a.mp4', body('1'), 5 * GB + 1)).rejects.toThrow(refused);
      disk.free = 1 * GB + 5;
      await expect(storage.receive('videos/a.mp4', body('123456'), 6)).rejects.toThrow(refused);
      await storage.receive('videos/a.mp4', body('12345'), 5);
      disk.free = 6 * GB;
      expect(await storage.hasRoom(5 * GB)).toBe(true);
      expect(await storage.hasRoom(5 * GB + 1)).toBe(false);
    });

    it('counts what has arrived of a file only once', async () => {
      const MiB = 1024 ** 2;
      let more: ReadableStreamDefaultController | undefined;
      const slow = new ReadableStream({
        start: (controller) => {
          more = controller;
        },
      });
      const receiving = storage.receive('uploads/a', slow, 3 * MiB);
      expect(await storage.hasRoom(5 * GB - MiB)).toBe(false);
      more?.enqueue(Buffer.alloc(2 * MiB));
      await expect.poll(() => storage.hasRoom(5 * GB - MiB)).toBe(true);
      expect(await storage.hasRoom(5 * GB - MiB + 1)).toBe(false);
      more?.enqueue(Buffer.alloc(MiB));
      more?.close();
      await receiving;
      expect(await storage.hasRoom(5 * GB)).toBe(true);
    });

    it('says so when the disk fills up on the way, and leaves nothing behind', async () => {
      const full = Object.assign(new Error('write failed'), { code: 'ENOSPC' });
      const breaks = new ReadableStream({ pull: (controller) => controller.error(full) });
      await expect(storage.receive('videos/a.mp4', breaks, 5)).rejects.toThrow(refused);
      expect(await readdir(join(dir, 'videos'))).toEqual([]);
    });
  });

  it.each(['../etc/passwd', 'uploads/../../x', 'other/a', 'uploads/a/b'])(
    'refuses the key %s',
    (key) => {
      expect(() => storage.path(key)).toThrow('Bad storage key');
    },
  );
});
