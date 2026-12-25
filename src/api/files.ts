import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline, Readable, Transform } from 'node:stream';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { z } from 'zod';
import type { PresetCatalog } from '../presets/catalog.ts';
import { ServiceError } from '../service/errors.ts';
import type { LocalStorage } from '../storage/local.ts';

const expired = () => new ServiceError('unauthorized', 'This link is not valid or has expired');
const missing = () => new ServiceError('not_found', 'No such file');

/** How often a video can be downloaded in full each day. Playing parts of it counts as parts. */
export const COPIES_PER_DAY = 10;
/** Samples need no account, so without a limit of their own they could use up everyone's downloads. */
const SAMPLES_SHARE = 0.2;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface FileOptions {
  /** Whether a file belongs to something that hasn't been deleted. */
  isKnown: (key: string) => boolean;
  now?: () => number;
  /** All videos together. Sending data can cost more than rendering it. */
  maxBytesPerDay?: number | undefined;
  /** Folder with songs and finished videos for everyone, made by `pnpm samples`. */
  samples?: string | undefined;
}

const SAMPLE_TYPES: Record<string, string> = {
  json: 'application/json',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  webm: 'video/webm',
  jpg: 'image/jpeg',
};

interface Limits {
  /** All files together. */
  maxBytes?: number | undefined;
  /** How often each file can be sent in full. */
  copies?: number;
  /** What this is a part of, and counts toward as well. */
  within?: Downloads;
}

/** Counts what is sent, for each file and in total. Starts again every day and on a restart. */
class Downloads {
  readonly #limits: Limits;
  #day = 0;
  #total = 0;
  #byKey = new Map<string, number>();

  constructor(limits: Limits) {
    this.#limits = limits;
  }

  /** Throws if this file, or everyone together, is at the limit. */
  check(key: string, size: number, now: number): void {
    const { maxBytes, copies, within } = this.#limits;
    within?.check(key, size, now);
    const day = Math.floor(now / DAY_MS);
    if (day !== this.#day) {
      this.#day = day;
      this.#total = 0;
      this.#byKey.clear();
    }
    if (maxBytes !== undefined && this.#total >= maxBytes) {
      throw new ServiceError('busy', 'We have sent all we can today. Try again tomorrow');
    }
    if (copies !== undefined && (this.#byKey.get(key) ?? 0) >= size * copies) {
      const message = `A video can be downloaded ${copies} times a day. Try again tomorrow`;
      throw new ServiceError('rate_limited', message);
    }
  }

  #add(key: string, bytes: number): void {
    const { within } = this.#limits;
    if (within) within.#add(key, bytes);
    this.#total += bytes;
    this.#byKey.set(key, (this.#byKey.get(key) ?? 0) + bytes);
  }

  /** Counts as the data goes out, so downloads at the same moment share the limit. */
  counter(key: string, size: number, now: () => number): Transform {
    return new Transform({
      transform: (chunk: Buffer, _encoding, done) => {
        try {
          this.check(key, size, now());
        } catch (error) {
          return done(error as Error);
        }
        this.#add(key, chunk.length);
        done(null, chunk);
      },
    });
  }
}

/** Stands in for a bucket's signed URLs when files are on the local disk. */
export function fileRoutes(storage: LocalStorage, options: FileOptions) {
  const now = options.now ?? Date.now;
  const maxBytes = options.maxBytesPerDay;
  const everything = new Downloads({ maxBytes });
  const videos = new Downloads({ copies: COPIES_PER_DAY, within: everything });
  const samples = new Downloads({
    maxBytes: maxBytes && maxBytes * SAMPLES_SHARE,
    within: everything,
  });
  /** Counts a file on its way out. Asking for its size alone is free. */
  const counted = (method: string, downloads: Downloads, key: string) =>
    method === 'HEAD'
      ? undefined
      : (size: number) => {
          downloads.check(key, size, now());
          return downloads.counter(key, size, now);
        };
  return new Hono()
    .get('/samples/:name{[\\w-]+\\.(json|mp3|mp4|webm|jpg)}', async (c) => {
      const name = c.req.param('name');
      const path = options.samples && join(options.samples, name);
      if (!path || !(await stat(path).catch(() => null))) {
        if (name === 'index.json') return c.json({ samples: [] });
        throw missing();
      }
      const type = SAMPLE_TYPES[name.split('.')[1] ?? ''] ?? '';
      const headers = { 'cache-control': 'public, max-age=3600' };
      const through = counted(c.req.method, samples, name);
      return sendFile(path, type, c.req.header('range'), headers, through);
    })
    .put('/files/*', async (c) => {
      const request = storage.verify('PUT', new URL(c.req.url), now());
      if (!request) throw expired();
      if (!c.req.raw.body) throw new ServiceError('invalid_request', 'Send the file as the body');
      const deleted = () =>
        new ServiceError('not_found', 'This upload has been deleted. Ask for a new one');
      if (!options.isKnown(request.key)) throw deleted();
      await storage.receive(request.key, c.req.raw.body, Number(request.extra));
      // It may have been deleted while the file was arriving.
      if (!options.isKnown(request.key)) {
        await storage.delete(request.key);
        throw deleted();
      }
      return c.body(null, 204);
    })
    .get('/files/*', async (c) => {
      const request = storage.verify('GET', new URL(c.req.url), now());
      if (!request) throw expired();
      const { key, extra } = request;
      const headers = {
        'cache-control': 'private, max-age=3600',
        'content-disposition': `inline; filename="${extra}"`,
      };
      const through = counted(c.req.method, videos, key);
      return sendFile(storage.path(key), 'video/mp4', c.req.header('range'), headers, through);
    });
}

const loopsSchema = z.array(z.object({ id: z.string(), name: z.string() }));

/** The website. */
export function pageRoutes(options: { catalog?: PresetCatalog; dataDir?: string } = {}) {
  const { catalog, dataDir } = options;
  const app = new Hono();
  // Loops of our own in `<dataDir>/backdrop` take the place of the few in the repository.
  if (catalog && dataDir) {
    app.get('/backdrop/index.json', async (c, next) => {
      const text = await readFile(join(dataDir, 'backdrop/index.json'), 'utf8').catch(() => null);
      if (text === null) return next();
      const loops = loopsSchema.parse(JSON.parse(text)).filter(({ id }) => catalog.get(id));
      return loops.length > 0 ? c.json(loops) : next();
    });
    const files = serveStatic({ root: dataDir });
    app.get('/backdrop/:name{\\w+\\.(jpg|mp4|milk)}', (c, next) =>
      catalog.get(c.req.param('name').split('.')[0] ?? '') ? files(c, next) : next(),
    );
  }
  return app.get('/*', serveStatic({ root: join(import.meta.dirname, '../../public') }));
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
  /** What the data goes through on its way out, given the size of the whole file. */
  through?: (size: number) => Transform,
): Promise<Response> {
  const size = await stat(path).then(
    (stats) => stats.size,
    () => null,
  );
  if (size === null) throw missing();
  const stream = (part?: { start: number; end: number }) => {
    const counter = through?.(size);
    const file = createReadStream(path, part);
    // Closes the file when the other end hangs up, which is no failure, whenever it happens.
    const body = counter ? pipeline(file, counter, () => {}) : file;
    body.on('error', () => {});
    return Readable.toWeb(body as Readable) as ReadableStream<Uint8Array>;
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
