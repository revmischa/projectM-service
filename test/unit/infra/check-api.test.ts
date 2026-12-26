import { expect, it } from 'vitest';
import { findApiProblems } from '../../../infra/check-api.ts';

const target = {
  url: 'https://site.test',
  urls: { public: 'https://public.test', back: 'https://back.test' },
  ...{ commit: 'abc', token: 'operator', off: [] },
};
type Change = (path: string, status: number, sent: Headers) => number;

/** Both functions behind CloudFront. `change` makes something wrong. */
const site =
  (change: Change = (_, status) => status, commit = 'abc') =>
  async (address: string, init: RequestInit = {}) => {
    const { hostname, pathname } = new URL(address);
    const sent = new Headers(init.headers);
    const answers: Record<string, () => number> = {
      '/v1/back/health': () => 200,
      '/v1/back/pause': () => (sent.get('authorization') === 'Bearer operator' ? 400 : 401),
      '/v1/offer': () => 200,
      '/mcp': () => 401,
    };
    const right = hostname === 'site.test' ? (answers[pathname]?.() ?? 404) : 403;
    return Response.json({ commit }, { status: change(pathname, right, sent) });
  };
const find = (fetcher: ReturnType<typeof site>, more = {}) =>
  findApiProblems({ ...target, ...more }, { fetcher, tries: 3, waitMs: 0 });

it('is happy when both answer, and only through CloudFront', async () => {
  expect(await find(site())).toEqual([]);
});

it('waits for an answer to become right', async () => {
  let count = 0;
  const slow = site((_, status) => (++count < 3 ? 403 : status));
  expect(await find(slow)).toEqual([]);
});

it.each([
  [
    'Authorization is not passed on',
    site((path, status) => (path === '/v1/back/pause' ? 401 : status)),
    ['/v1/back/pause with the token answers 401, not 400'],
  ],
  ['the back is another version', site(undefined, 'old'), ['The back is old, not abc']],
  [
    'the public one does not start',
    site((path, status) => (/offer|mcp/.test(path) && status !== 403 ? 502 : status)),
    ['/v1/offer answers 502, not 200'],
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

it('says when nothing answers at all', async () => {
  const fetcher = async () => {
    throw new Error('no address');
  };
  expect((await find(fetcher))[0]).toContain('no address');
});

it('expects nothing of one that is turned off', async () => {
  const none = site((path, status) => (status === 403 || !/^\/(v1|mcp)/.test(path) ? status : 503));
  expect(await find(none, { off: ['public', 'back'] })).toEqual([]);
});
