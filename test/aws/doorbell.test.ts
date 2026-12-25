import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  SQSClient,
  type SQSClientConfig,
} from '@aws-sdk/client-sqs';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  type DoorbellLogin,
  doorbell,
  Listener,
  type ListenerOptions,
} from '../../src/service/doorbell.ts';
import { type StandIn, startStandIn } from './stand-in.ts';

const HOUR = 60 * 60 * 1000;
let aws: StandIn;
let client: SQSClient;
let url: string;
let stopping: AbortController;
let running: Promise<void> | undefined;
let logged: string[];
let onLog: (message: string) => void;
let hours: number;
let canWork: boolean;

beforeAll(async () => {
  aws = await startStandIn();
  client = new SQSClient({ ...aws.config, useQueueUrlAsEndpoint: false });
});
afterAll(async () => {
  client?.destroy();
  await aws?.stop();
});
beforeEach(async () => {
  const { QueueUrl } = await client.send(new CreateQueueCommand({ QueueName: randomUUID() }));
  url = QueueUrl ?? '';
  stopping = new AbortController();
  logged = [];
  onLog = () => {};
  hours = 0;
  canWork = true;
});
afterEach(async () => {
  stopping.abort();
  await running;
});

const access = (expiresAt = Date.now() + HOUR): DoorbellLogin => ({
  ...{ url, expiresAt, credentials: aws.config.credentials },
});
function listen(login: ListenerOptions['login'], config: SQSClientConfig = {}) {
  const listener = new Listener({
    ...{ login, tryAgainMs: 50, now: () => Date.now() + hours * HOUR },
    log: (message) => {
      logged.push(message);
      onLog(message);
    },
    canWork: () => canWork,
    client: { ...aws.config, useQueueUrlAsEndpoint: false, ...config },
  });
  running = listener.run(stopping.signal);
  return listener;
}
/** How long it waits. It would look by itself after 5 seconds. */
async function timed(listener: Listener) {
  const from = performance.now();
  await listener.wait(stopping.signal, 5000);
  return performance.now() - from;
}

it('wakes the worker as soon as there is work', async () => {
  const listener = listen(async () => access());
  // Something may have come before it listened.
  expect(await timed(listener)).toBeLessThan(3000);
  const waiting = timed(listener);
  await doorbell(client, url)();
  expect(await waiting).toBeLessThan(3000);
  await expect
    .poll(async () => {
      const AttributeNames = ['ApproximateNumberOfMessagesNotVisible' as const];
      const ask = new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames });
      return (await client.send(ask)).Attributes?.ApproximateNumberOfMessagesNotVisible;
    })
    .toBe('0');
});

it('remembers a ring from during a render, and only once', async () => {
  const listener = listen(async () => access());
  await listener.wait(stopping.signal);
  await doorbell(client, url)();
  await new Promise((done) => setTimeout(done, 1000));
  expect(await timed(listener)).toBeLessThan(100);
  const from = performance.now();
  await listener.wait(stopping.signal, 300);
  expect(performance.now() - from).toBeGreaterThan(250);
});

it('gets a new login before the old one ends, and after trouble', async () => {
  let logins = 0;
  onLog = (message) => {
    // An hour goes by as soon as it works.
    if (message === 'listening again') hours++;
  };
  const listener = listen(async () => {
    logins++;
    if (logins < 3) throw new Error('no connection');
    return access(Date.now() + (hours + 1) * HOUR);
  });
  await expect.poll(() => logins).toBe(4);
  await listener.wait(stopping.signal);
  expect(logged).toEqual(['could not listen', 'listening again']);
});

it('pauses after a login that ends too soon', async () => {
  let logins = 0;
  listen(async () => {
    logins++;
    return access(Date.now() + 60_000);
  });
  await new Promise((done) => setTimeout(done, 500));
  expect(logins).toBeGreaterThan(1);
  expect(logins).toBeLessThan(12);
  expect(logged).toEqual(['could not listen']);
});

it('asks again as soon as it can no longer listen', async () => {
  // Has nothing at first, and then something is wrong.
  const server = createServer((_request, response) => {
    if (answers++ > 0) setTimeout(() => response.writeHead(400).end('{}'), 300);
    else response.end('{}');
  });
  let answers = 0;
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const listener = listen(async () => access(), { endpoint });
  await listener.wait(stopping.signal);
  expect(await timed(listener)).toBeLessThan(3000);
  expect(logged).toEqual(['could not listen']);
  server.close();
});

it('asks for nothing while the worker cannot render', async () => {
  let asked = 0;
  const server = createServer((_request, response) => {
    asked++;
    setTimeout(() => response.end('{}'), 20);
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const pause = () => new Promise((done) => setTimeout(done, 300));
  canWork = false;
  listen(async () => access(), { endpoint });
  await pause();
  expect(asked).toBe(0);
  canWork = true;
  await expect.poll(() => asked).toBeGreaterThan(2);
  canWork = false;
  await pause();
  const before = asked;
  await pause();
  expect(asked).toBe(before);
  canWork = true;
  await expect.poll(() => asked).toBeGreaterThan(before);
  expect(logged).toEqual([]);
  server.close();
});

it('stops at once', async () => {
  const listener = listen(async () => access());
  await listener.wait(stopping.signal);
  const waiting = timed(listener);
  stopping.abort();
  expect(await waiting).toBeLessThan(1000);
  await running;
});
