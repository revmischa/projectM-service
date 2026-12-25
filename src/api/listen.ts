import type { Server } from 'node:http';
import { type HttpBindings, serve } from '@hono/node-server';
import type { Hono } from 'hono';

/** For a whole request. 200 MB takes this long at half a megabit per second. */
const REQUEST_MS = 60 * 60 * 1000;
/** For a video from a worker, which can be 9 GB. */
const WORKER_REQUEST_MS = 6 * REQUEST_MS;
/** For a connection on which nothing moves. */
const IDLE_MS = 2 * 60 * 1000;

/**
 * Starts the HTTP server. Uploads may be slow, but a connection that has gone
 * quiet is closed. A browser that paused a video asks for the rest again.
 */
export async function listen(
  fetch: Hono<{ Bindings: HttpBindings }>['fetch'],
  { port, host }: { port: number; host: string },
  idleMs = IDLE_MS,
  requestMs = REQUEST_MS,
): Promise<Server> {
  const serverOptions = { requestTimeout: WORKER_REQUEST_MS };
  const server = serve({ fetch, port, hostname: host, serverOptions }) as Server;
  server.setTimeout(idleMs);
  server.on('request', (request) => {
    if (request.url?.startsWith('/files/videos/')) return;
    const tooLong = setTimeout(() => request.complete || request.destroy(), requestMs);
    request.once('close', () => clearTimeout(tooLong));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  return server;
}
