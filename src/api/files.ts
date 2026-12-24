import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import type { PresetCatalog } from '../presets/catalog.ts';
import { ServiceError } from '../service/errors.ts';
import type { LocalStorage } from '../storage/local.ts';

const expired = () => new ServiceError('unauthorized', 'This link is not valid or has expired');
const missing = () => new ServiceError('not_found', 'No such file');

/** Stands in for a bucket's signed URLs when files are on the local disk. */
export function fileRoutes(storage: LocalStorage, now: () => number = Date.now) {
  return new Hono()
    .put('/files/*', async (c) => {
      const request = storage.verify('PUT', new URL(c.req.url), now());
      if (!request) throw expired();
      if (!c.req.raw.body) throw new ServiceError('invalid_request', 'Send the file as the body');
      await storage.receive(request.key, c.req.raw.body, Number(request.extra));
      return c.body(null, 204);
    })
    .get('/files/*', async (c) => {
      const request = storage.verify('GET', new URL(c.req.url), now());
      if (!request) throw expired();
      return sendFile(storage.path(request.key), 'video/mp4', c.req.header('range'), {
        'cache-control': 'private, max-age=3600',
        'content-disposition': `inline; filename="${request.extra}"`,
      });
    });
}

/** The website. */
export function pageRoutes() {
  return new Hono().get('/*', serveStatic({ root: join(import.meta.dirname, '../../public') }));
}

/** What belongs to a preset: a picture, and the equations and shaders it is made of. */
export function presetFileRoutes(
  catalog: PresetCatalog,
  { thumbnails, pack }: { thumbnails: string; pack: string },
) {
  const headers = { 'cache-control': 'public, max-age=86400' };
  // Only ids in the catalog, so removed presets disappear here too.
  const find = (id: string) => {
    const preset = catalog.get(id);
    if (!preset) throw missing();
    return preset;
  };
  return new Hono()
    .get('/v1/presets/:id/thumbnail.jpg', async (c) => {
      const { id } = find(c.req.param('id'));
      return sendFile(join(thumbnails, `${id}.jpg`), 'image/jpeg', undefined, headers);
    })
    .get('/v1/presets/:id/source.milk', async (c) => {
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
): Promise<Response> {
  const size = await stat(path).then(
    (stats) => stats.size,
    () => null,
  );
  if (size === null) throw missing();
  const common = { ...headers, 'content-type': type, 'accept-ranges': 'bytes' };
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(range ?? '') ?? [];
  if (!from && !to) {
    return new Response(stream(path), { headers: { ...common, 'content-length': String(size) } });
  }
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  if (start > end) {
    return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
  }
  return new Response(stream(path, { start, end }), {
    status: 206,
    headers: {
      ...common,
      'content-length': String(end - start + 1),
      'content-range': `bytes ${start}-${end}/${size}`,
    },
  });
}

const stream = (path: string, range?: { start: number; end: number }) =>
  Readable.toWeb(createReadStream(path, range)) as ReadableStream<Uint8Array>;
