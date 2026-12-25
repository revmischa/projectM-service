import { afterEach, beforeEach, expect, it } from 'vitest';
import { SECURITY_HEADERS } from '../../../infra/headers.ts';
import { createApp } from '../../../src/api/app.ts';
import { harness } from '../service/harness.ts';

let h: Awaited<ReturnType<typeof harness>>;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

it('are the ones that the service sends', async () => {
  const app = createApp({
    ...{ service: h.service, signIn: h.signIn, clientIp: () => '', log: () => {} },
  });
  const { headers } = await app.request('/v1/preset-categories');
  const own = [...headers].filter(([name]) => !['content-type', 'cache-control'].includes(name));
  expect(Object.fromEntries(own)).toEqual(SECURITY_HEADERS);
});
