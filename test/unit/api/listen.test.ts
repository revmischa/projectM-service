import type { Server } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Hono } from 'hono';
import { afterEach, expect, it } from 'vitest';
import { listen } from '../../../src/api/listen.ts';

const host = '127.0.0.1';
let server: Server;
afterEach(() => {
  server.closeAllConnections();
  server.close();
});

const IDLE_MS = 300;
/** Sends a body of three bytes, waiting before each, and returns the answer. */
async function send(waitMs: number, path = '/'): Promise<string> {
  const { port } = server.address() as AddressInfo;
  const socket = connect(port, 'localhost');
  let answer = '';
  socket.on('data', (chunk) => {
    answer += chunk;
  });
  socket.on('error', () => {});
  const closed = new Promise((done) => socket.on('close', done));
  socket.write(
    `PUT ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 3\r\n\r\n`,
  );
  for (const byte of 'abc') {
    await sleep(waitMs);
    if (!socket.destroyed) socket.write(byte);
  }
  await closed;
  return answer;
}

it('gives a slow upload time, but closes a connection that goes quiet', async () => {
  const app = new Hono().put('/', async (c) => c.text(`got ${await c.req.text()}`));
  server = await listen(app.fetch, { port: 0, host }, IDLE_MS);
  // Longer in total than a connection may be quiet for.
  expect(await send(IDLE_MS / 2)).toContain('got abc');
  expect(await send(IDLE_MS * 3)).toBe('');
});

it('has a limit for whole requests, and a longer one for what a worker sends', async () => {
  const app = new Hono().put('*', async (c) => c.text(`got ${await c.req.text()}`));
  server = await listen(app.fetch, { port: 0, host }, IDLE_MS * 10, IDLE_MS);
  expect(await send(IDLE_MS / 2)).toBe('');
  expect(await send(IDLE_MS / 2, '/worker/renders/x/video')).toContain('got abc');
  expect(await send(IDLE_MS / 10)).toContain('got abc');
});

it('says so when the port is taken', async () => {
  server = await listen(() => new Response(), { port: 0, host });
  const { port } = server.address() as AddressInfo;
  await expect(listen(() => new Response(), { port, host })).rejects.toThrow('EADDRINUSE');
});
