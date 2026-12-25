import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { serveStatic } from '@hono/node-server/serve-static';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { PresetCatalog } from '../presets/catalog.ts';
import { ServiceError } from '../service/errors.ts';
import { NO_ROOM } from '../service/remote-queue.ts';
import type { LocalStorage } from '../storage/local.ts';
import { dispositionOf } from '../storage/storage.ts';
import type { DownloadEnv } from './downloads.ts';

const expired = () => new ServiceError('unauthorized', 'This link is not valid or has expired');
const missing = () => new ServiceError('not_found', 'No such file');

/** Not signed, since anyone with the link may save the file as well. */
export const isSaved = (c: Context) => c.req.query('save') !== undefined;

export interface FileOptions {
  /** Whether a file belongs to something that hasn't been deleted. */
  isKnown: (key: string) => Promise<boolean>;
  /** The account that a video belongs to. */
  ownerOf: (key: string) => Promise<string | undefined>;
  now?: () => number;
  /** Folder with songs and finished videos for everyone, made by `pnpm samples`. */
  samples?: string | undefined;
}

const SAMPLE_TYPES: Record<string, string> = {
  json: 'application/json',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  m3u8: 'application/vnd.apple.mpegurl',
  jpg: 'image/jpeg',
};

/** Stands in for a bucket's signed URLs when files are on the local disk. */
export function fileRoutes(storage: LocalStorage, options: FileOptions) {
  const now = options.now ?? Date.now;
  return new Hono<DownloadEnv>()
    .get('/samples/:name{[\\w-]+\\.(json|mp3|mp4|m3u8|jpg)}', async (c) => {
      const name = c.req.param('name');
      const path = options.samples && join(options.samples, name);
      if (!path || !(await stat(path).catch(() => null))) {
        if (name === 'index.json') return c.json({ samples: [] });
        throw missing();
      }
      const type = SAMPLE_TYPES[name.split('.')[1] ?? ''] ?? '';
      // Someone who comes back should see right away that a song was added or taken out.
      const isList = name.endsWith('.json');
      const headers = { 'cache-control': isList ? 'no-cache' : 'public, max-age=3600' };
      // The list is a part of the page.
      const start = isList ? undefined : c.get('startDownload');
      const onSend = start && ((size: number) => start({ key: name, size }));
      return sendFile(path, type, c.req.header('range'), headers, onSend);
    })
    .put('/files/*', async (c) => {
      const request = storage.verify('PUT', new URL(c.req.url), now());
      if (!request) throw expired();
      if (!c.req.raw.body) throw new ServiceError('invalid_request', 'Send the file as the body');
      const deleted = () =>
        new ServiceError('not_found', 'This upload has been deleted. Ask for a new one');
      if (!(await options.isKnown(request.key))) throw deleted();
      try {
        await storage.receive(request.key, c.req.raw.body, Number(request.extra));
      } catch (error) {
        const code = error instanceof ServiceError ? error.code : undefined;
        if (!request.key.startsWith('videos/')) throw error;
        // Only our own worker sends those. It tries again for a while, and doesn't make the video again if
        // that never helps.
        if (code === 'busy') return c.text('No room for this video', NO_ROOM);
        if (code !== 'conflict') throw error;
        // The connection broke, and we haven't noticed yet.
        throw new ServiceError('busy', 'Still receiving this video. Try again in a moment');
      }
      // It may have been deleted while the file was arriving.
      if (!(await options.isKnown(request.key))) {
        await storage.delete(request.key);
        throw deleted();
      }
      return c.body(null, 204);
    })
    .get('/files/*', async (c) => {
      const request = storage.verify('GET', new URL(c.req.url), now());
      if (!request) throw expired();
      const { key, extra } = request;
      if (key.startsWith('uploads/')) {
        // Only our own worker gets those, so they are no downloads that count.
        if (!(await options.isKnown(key))) throw missing();
        return sendFile(storage.path(key), 'application/octet-stream', undefined, {
          'cache-control': 'no-store',
        });
      }
      const account = await options.ownerOf(key);
      if (!account) throw missing();
      const headers = {
        'cache-control': 'private, max-age=3600',
        'content-disposition': dispositionOf({ filename: extra, isSaved: isSaved(c) }),
      };
      const onSend = (size: number) => c.get('startDownload')?.({ key, size, account });
      return sendFile(storage.path(key), 'video/mp4', c.req.header('range'), headers, onSend);
    });
}

const loopsSchema = z.array(z.object({ id: z.string(), name: z.string() }));

const PLAYER = fileURLToPath(import.meta.resolve('hls.js/dist/hls.light.min.mjs'));

const LOOP_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  mp4: 'video/mp4',
  milk: 'text/plain',
};

/** The website. */
export function pageRoutes(options: { catalog?: PresetCatalog; dataDir?: string } = {}) {
  const { catalog, dataDir } = options;
  const website = join(import.meta.dirname, '../../public');
  // Loops of our own in `<dataDir>/backdrop` take the place of the few in the repository.
  const ours = dataDir && join(dataDir, 'backdrop');
  const isShown = (id: string) => catalog?.get(id) !== undefined;
  return (
    new Hono<DownloadEnv>()
      .get('/backdrop/index.json', async (c, next) => {
        if (!ours) return next();
        const loops = await readFile(join(ours, 'index.json'), 'utf8')
          .then((text) => loopsSchema.parse(JSON.parse(text)))
          .catch(() => []);
        const shown = loops.filter(({ id }) => isShown(id));
        return shown.length > 0 ? c.json(shown) : next();
      })
      .get('/backdrop/:name{\\w+\\.(jpg|mp4|milk)}', async (c) => {
        const name = c.req.param('name');
        const [id = '', type = ''] = name.split('.');
        const exists = (path: string) =>
          stat(path).then(
            () => true,
            () => false,
          );
        const own = ours && isShown(id) ? join(ours, name) : undefined;
        const path = own && (await exists(own)) ? own : join(website, 'backdrop', name);
        // Counts with the samples, so that the page itself goes on when they have used up their share.
        const start = type === 'mp4' ? c.get('startDownload') : undefined;
        const onSend = start && ((size: number) => start({ key: name, size }));
        const headers = { 'cache-control': 'public, max-age=3600' };
        return sendFile(path, LOOP_TYPES[type] ?? '', c.req.header('range'), headers, onSend);
      })
      // Plays the samples in browsers that can't do it by themselves.
      .get('/vendor/hls.js', () =>
        sendFile(PLAYER, 'text/javascript', undefined, {
          'cache-control': 'public, max-age=86400',
        }),
      )
      .get('/*', serveStatic({ root: website }))
  );
}

/** What belongs to a preset: a picture, and the equations and shaders it is made of. */
export function presetFileRoutes(
  catalog: PresetCatalog,
  { thumbnails, pack }: { thumbnails: string; pack: string },
) {
  // Short, because a removed preset should also leave the caches soon.
  const headers = { 'cache-control': 'public, max-age=3600' };
  // Only ids in the catalog, so removed presets disappear here too.
  const find = (id: string) => {
    const preset = catalog.get(id);
    if (!preset) throw missing();
    return preset;
  };
  return new Hono()
    .get('/presets/:id/thumbnail.jpg', async (c) => {
      const { id } = find(c.req.param('id'));
      return sendFile(join(thumbnails, `${id}.jpg`), 'image/jpeg', undefined, headers);
    })
    .get('/presets/:id/source.milk', async (c) => {
      const { path } = find(c.req.param('id'));
      return sendFile(join(pack, path), 'text/plain', undefined, headers);
    });
}

/** Browsers need ranges to seek in a video, and Safari to play it at all. */
async function sendFile(
  path: string,
  type: string,
  range: string | undefined,
  headers: Record<string, string>,
  /** Gets the size of the whole file. Can throw to not send it. */
  onSend?: (size: number) => void,
): Promise<Response> {
  const size = await stat(path).then(
    (stats) => stats.size,
    () => null,
  );
  if (size === null) throw missing();
  const stream = (part?: { start: number; end: number }) => {
    onSend?.(size);
    const file = createReadStream(path, part);
    // Someone who hangs up halfway is no failure, whenever it happens.
    file.on('error', () => {});
    return Readable.toWeb(file) as ReadableStream<Uint8Array>;
  };
  const common = { ...headers, 'content-type': type, 'accept-ranges': 'bytes' };
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(range ?? '') ?? [];
  if (!from && !to) {
    return new Response(stream(), { headers: { ...common, 'content-length': String(size) } });
  }
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  if (start > end) {
    return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
  }
  return new Response(stream({ start, end }), {
    status: 206,
    headers: {
      ...common,
      'content-length': String(end - start + 1),
      'content-range': `bytes ${start}-${end}/${size}`,
    },
  });
}
