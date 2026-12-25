import { randomUUID } from 'node:crypto';
import { CreateQueueCommand, GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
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
});
afterEach(async () => {
  stopping.abort();
  await running;
});

const access = (expiresAt = Date.now() + HOUR): DoorbellLogin => ({
  ...{ url, expiresAt, credentials: aws.config.credentials },
});
function listen(login: ListenerOptions['login']) {
  const listener = new Listener({
    ...{ login, tryAgainMs: 50, log: (message: string) => logged.push(message) },
    client: { ...aws.config, useQueueUrlAsEndpoint: false },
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
  const listener = listen(async () => {
    logins++;
    if (logins < 3) throw new Error('no connection');
    // The first that works has almost ended.
    return access(logins === 3 ? Date.now() + 1000 : undefined);
  });
  await expect.poll(() => logins).toBe(4);
  await listener.wait(stopping.signal);
  expect(logged).toEqual(['could not listen', 'listening again']);
});

it('stops at once', async () => {
  const listener = listen(async () => access());
  await listener.wait(stopping.signal);
  const waiting = timed(listener);
  stopping.abort();
  expect(await waiting).toBeLessThan(1000);
  await running;
});
