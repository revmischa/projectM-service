import { expect, it } from 'vitest';
import { findApiProblems } from '../../../infra/check-api.ts';
import { createApp } from '../../../src/api/app.ts';
import { harness } from '../service/harness.ts';

const target = {
  url: 'https://site.test',
  urls: { public: 'https://public.test', back: 'https://back.test' },
  ...{ commit: 'abc', token: 'operator', off: [] },
};
type Change = (path: string, status: number, sent: Headers) => number;

/** Both functions behind CloudFront. `change` makes something wrong. */
const site =
  (change: Change = (_, status) => status, commit = 'abc', keepsKeys = true) =>
  async (address: string, init: RequestInit = {}) => {
    const { hostname, pathname } = new URL(address);
    const sent = new Headers(init.headers);
    const answers: Record<string, () => number> = {
      '/v1/back/health': () => 200,
      '/v1/back/pause': () => (sent.get('authorization') === 'Bearer operator' ? 400 : 401),
      '/v1/offer': () => 200,
      '/mcp': () => 401,
      '/v1/account': () => 401,
    };
    const right = hostname === 'site.test' ? (answers[pathname]?.() ?? 404) : 403;
    const message = sent.has('authorization') && keepsKeys ? 'Unknown key' : 'Send your key';
    const status = change(pathname, right, sent);
    return Response.json({ commit, error: { message } }, { status });
  };
const find = (fetcher: ReturnType<typeof site>, more = {}) =>
  findApiProblems({ ...target, ...more }, { fetcher, limitMs: 50, waitMs: 10 });

it('is happy when both answer, and only through CloudFront', async () => {
  expect(await find(site())).toEqual([]);
});

it('waits for an answer to become right', async () => {
  const start = Date.now();
  const slow = site((_, status) => (Date.now() < start + 30 ? 418 : status));
  expect(await findApiProblems(target, { fetcher: slow, limitMs: 2000, waitMs: 5 })).toEqual([]);
});

it.each([
  [
    'Authorization is not passed on',
    site((path, status) => (path === '/v1/back/pause' ? 401 : status)),
    ['/v1/back/pause with the token answers 401, not 400'],
  ],
  [
    'the keys of visitors get lost',
    site(undefined, 'abc', false),
    ["Visitors' keys don't get to the service"],
  ],
  ['the back is another version', site(undefined, 'old'), ['The back is old, not abc']],
  [
    'the public one does not start',
    site((path, status) => (/offer|mcp/.test(path) && status !== 403 ? 502 : status)),
    ['/v1/offer answers 502, not 200', '/mcp without a key answers 502, not 401'],
  ],
  [
    'anyone can call them directly',
    site((_, status) => (status === 403 ? 200 : status)),
    [
      'The public function by itself answers 200, not 403',
      'The back function by itself answers 200, not 403',
    ],
  ],
  [
    'S3 does not say that a visual is missing',
    site((path, status) => (path.startsWith('/presets/') ? 403 : status)),
    ['/presets/000000000000/source.milk answers 403, not 404'],
  ],
])('says so when %s', async (_, fetcher, problems) => {
  expect(await find(fetcher)).toEqual(problems);
});

it('takes one time limit for all of them, however many are wrong', async () => {
  const start = Date.now();
  const problems = await findApiProblems(target, {
    ...{ fetcher: site(() => 502), limitMs: 200, waitMs: 20 },
  });
  expect(problems).toHaveLength(9);
  expect(Date.now() - start).toBeLessThan(1000);
});

it('says when nothing answers at all', async () => {
  const fetcher = async () => {
    throw new Error('no address');
  };
  expect((await find(fetcher))[0]).toContain('no address');
});

it('expects nothing of one that is turned off', async () => {
  // Also to someone who asks it directly.
  const none = site((path, status) => (/^\/(v1|mcp)/.test(path) ? 503 : status));
  expect(await find(none, { off: ['public', 'back'] })).toEqual([]);
});

it('can tell from the answers of the service whether a key got there', async () => {
  const { service, signIn, close } = await harness();
  const app = createApp({ service, signIn, clientIp: () => '', log: () => {} });
  /** The real answer about accounts, and the ones from above for everything else. */
  const through =
    (keepsKeys: boolean): ReturnType<typeof site> =>
    async (address, init = {}) =>
      address === 'https://site.test/v1/account'
        ? app.request('/v1/account', keepsKeys ? init : {})
        : site()(address, init);
  expect(await find(through(true))).toEqual([]);
  expect(await find(through(false))).toEqual(["Visitors' keys don't get to the service"]);
  await close();
});
