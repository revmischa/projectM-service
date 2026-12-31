import { afterEach, beforeEach, expect, it } from 'vitest';
import { SECURITY_HEADERS } from '../../../infra/headers.ts';
import { createApp } from '../../../src/api/app.ts';
import { harness } from '../service/harness.ts';

let h: Awaited<ReturnType<typeof harness>>;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

/** Of the service, for a page that sends songs to these. */
async function headersOf(fileOrigins: string[]) {
  const app = createApp({
    ...{ service: h.service, signIn: h.signIn, clientIp: () => '', log: () => {} },
    fileOrigins,
  });
  const { headers } = await app.request('/v1/preset-categories');
  // These are different for each answer.
  const varies = ['content-type', 'cache-control', 'x-request-id'];
  return Object.fromEntries([...headers].filter(([name]) => !varies.includes(name)));
}

it('are the ones that the service sends', async () => {
  expect(await headersOf([])).toEqual(SECURITY_HEADERS);
  // For a service whose files are at another address.
  const { 'content-security-policy': policy } = await headersOf(['https://files.example']);
  expect(policy).toContain("connect-src 'self' https://files.example");
});
