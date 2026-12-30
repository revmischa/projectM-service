import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../../src/api/app.ts';
import { SIGN_INS_PER_MINUTE } from '../../../src/service/tiers.ts';
import { authenticator } from '../service/authenticator.ts';
import { DAY, harness } from '../service/harness.ts';
import { fakeProvider } from '../service/provider.ts';

const HTTPS = 'https://videos.example';
let h: Awaited<ReturnType<typeof harness>>;
let provider: Awaited<ReturnType<typeof fakeProvider>>;
let app: ReturnType<typeof createApp>;
let cookie: string;
let setCookie: string | null;

async function start(baseUrl: string, withGoogle = true) {
  provider = await fakeProvider(`${baseUrl}/v1/session/google/callback`);
  h = await harness({ baseUrl, google: withGoogle ? provider.google : undefined });
  const { service, signIn } = h;
  app = createApp({ service, signIn, clientIp: () => '192.0.2.7', log: () => {} });
  cookie = '';
}
async function stop() {
  await h.close();
  await provider.close();
}
beforeEach(async () => start(HTTPS));
afterEach(stop);

/** As a page of this site would, unless told otherwise. */
async function call(method: string, path: string, body?: unknown, headers = {}) {
  const response = await app.request(path, {
    method,
    headers: {
      ...{ cookie, origin: h.signIn.origin, 'content-type': 'application/json' },
      // The page says which account it shows.
      'x-account': (await h.signIn.account(cookie.split('=')[1]))?.id ?? '',
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0] ?? '';
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text ? JSON.parse(text) : null,
  };
}
const session = async () => (await call('GET', '/v1/session')).body;
const refused = (status: number, code: string) => ({ status, body: { error: { code } } });

async function save() {
  const device = authenticator(h.signIn.origin);
  const { body } = await call('POST', '/v1/session/passkeys/options');
  const answer = await call('POST', '/v1/session/passkeys', device.create(body));
  expect(answer.status).toBe(204);
  return device;
}

describe('the session cookie', () => {
  it('is only made when there is an account, and can only be read by us', async () => {
    expect(await session()).toEqual({
      account: null,
      signIns: [],
      hasKey: false,
      google: true,
      keysOpenAccounts: false,
    });
    expect(setCookie).toBeNull();
    expect((await call('GET', '/v1/account')).status).toBe(401);
    expect((await call('POST', '/v1/session')).status).toBe(204);
    expect(setCookie).toMatch(/^__Host-session=[\w-]{43};/);
    for (const part of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) {
      expect(setCookie).toContain(part);
    }
    expect(setCookie).not.toContain('Domain');
    const { account } = await session();
    expect((await call('GET', '/v1/account')).body).toEqual(account);
    expect((await call('POST', '/v1/uploads', { bytes: 4 })).status).toBe(201);
    await call('POST', '/v1/session');
    expect((await session()).account.id).toBe(account.id);
  });

  it('has another name without HTTPS', async () => {
    await stop();
    await start('http://localhost:19700');
    await call('POST', '/v1/session');
    expect(setCookie).toMatch(/^session=/);
    expect(setCookie).not.toContain('Secure');
  });

  it('stops working when it has expired, and is sent again before that', async () => {
    await call('POST', '/v1/session');
    h.clock.now += 100 * DAY;
    expect((await session()).account).not.toBeNull();
    expect(setCookie).toContain('Max-Age=15552000');
    h.clock.now += 181 * DAY;
    expect((await session()).account).toBeNull();
    expect((await call('GET', '/v1/renders')).status).toBe(401);
  });

  it('changes nothing for requests from other sites', async () => {
    await call('POST', '/v1/session');
    const wrong = refused(403, 'wrong_origin');
    for (const origin of ['https://example.com', 'null', 'http://videos.example', '']) {
      for (const [method, path] of [
        ['POST', '/v1/uploads'],
        ['DELETE', '/v1/account'],
        ['POST', '/v1/checkout'],
        ['POST', '/v1/session'],
        ['DELETE', '/v1/session'],
        ['POST', '/v1/session/key'],
        ['POST', '/v1/session/sign-in/options'],
      ] as const) {
        expect(await call(method, path, undefined, { origin })).toMatchObject(wrong);
      }
    }
    expect((await call('GET', '/v1/renders', undefined, { origin: '' })).status).toBe(200);
    expect((await session()).account).not.toBeNull();
  });

  it('is not needed with an API key, from anywhere, and is no key itself', async () => {
    const { apiKey, account } = await h.service.createAccount('192.0.2.7');
    await call('POST', '/v1/session');
    const withKey = { authorization: `Bearer ${apiKey}`, origin: 'https://example.com' };
    expect((await call('GET', '/v1/account', undefined, withKey)).body.id).toBe(account.id);
    expect((await call('POST', '/v1/uploads', { bytes: 4 }, withKey)).status).toBe(201);
    const wrongKey = { authorization: 'Bearer pm_wrong' };
    expect((await call('GET', '/v1/account', undefined, wrongKey)).status).toBe(401);
    expect((await call('POST', '/mcp', {})).status).toBe(401);
    // A key is for making videos, not for getting into the account.
    cookie = '';
    expect((await call('POST', '/v1/session/key', undefined, withKey)).status).toBe(403);
    const fromHere = { authorization: `Bearer ${apiKey}` };
    expect((await call('POST', '/v1/session/key', undefined, fromHere)).status).toBe(401);
  });
});

it('saves an account, signs out and in again, and adds and removes ways in', async () => {
  await call('POST', '/v1/session');
  const { account } = await session();
  expect(await call('DELETE', '/v1/session')).toMatchObject(refused(409, 'conflict'));
  const device = await save();
  expect((await session()).signIns).toMatchObject([{ id: device.id, provider: 'passkey' }]);
  const path = `/v1/session/sign-ins/passkey/${device.id}`;
  expect(await call('DELETE', path)).toMatchObject(refused(409, 'conflict'));

  expect((await call('DELETE', '/v1/session')).status).toBe(204);
  expect(setCookie).toMatch(/^__Host-session=;.*Max-Age=0/);
  expect((await session()).account).toBeNull();
  const { body: options } = await call('POST', '/v1/session/sign-in/options');
  expect(options).toMatchObject({ rpId: 'videos.example', userVerification: 'required' });
  const visitor = cookie;
  const proof = device.get(options);
  expect((await call('POST', '/v1/session/sign-in', proof)).status).toBe(204);
  expect(cookie).not.toBe(visitor);
  expect((await session()).account.id).toBe(account.id);
  const again = await call('POST', '/v1/session/sign-in', proof);
  expect(again).toMatchObject(refused(401, 'sign_in_failed'));

  await save();
  expect((await call('DELETE', path)).status).toBe(204);
  expect((await session()).signIns).toHaveLength(1);
  expect(await call('POST', '/v1/session/passkeys', { id: 'x' })).toMatchObject(
    refused(400, 'invalid_request'),
  );
});

it('asks for a sign-in before deleting a saved account, and refuses a key', async () => {
  await call('POST', '/v1/session');
  const device = await save();
  const { apiKey } = (await call('POST', '/v1/session/key')).body;
  const withKey = { authorization: `Bearer ${apiKey}` };
  expect(await call('DELETE', '/v1/account', undefined, withKey)).toMatchObject(
    refused(403, 'website_only'),
  );
  h.clock.now += 11 * 60 * 1000;
  for (const [method, path] of [
    ['DELETE', '/v1/account'],
    ['POST', '/v1/session/passkeys/options'],
    ['POST', '/v1/session/google?link=true'],
    ['DELETE', `/v1/session/sign-ins/passkey/${device.id}`],
  ] as const) {
    expect(await call(method, path)).toMatchObject(refused(403, 'confirm_first'));
  }
  const { body: options } = await call('POST', '/v1/session/sign-in/options');
  await call('POST', '/v1/session/sign-in', device.get(options));
  expect((await call('DELETE', '/v1/account')).status).toBe(204);
  expect((await session()).account).toBeNull();
});

it('only makes permanent changes to the account that the page shows', async () => {
  await call('POST', '/v1/session');
  const shown = (await session()).account.id;
  cookie = '';
  await call('POST', '/v1/session');
  const device = await save();
  await save();
  const before = await session();
  for (const [method, path, body] of [
    ['DELETE', '/v1/account'],
    ['POST', '/v1/session/key'],
    ['DELETE', '/v1/session/key'],
    ['POST', '/v1/session/passkeys/options'],
    ['POST', '/v1/session/passkeys', device.create({ challenge: 'x', user: { id: 'x' } } as never)],
    ['POST', '/v1/session/google?link=true'],
    ['DELETE', `/v1/session/sign-ins/passkey/${device.id}`],
  ] as const) {
    for (const id of [shown, '']) {
      const answer = await call(method, path, body, { 'x-account': id });
      expect({ path, ...answer }).toMatchObject({ path, ...refused(409, 'other_account') });
    }
  }
  expect(await session()).toEqual(before);
});

it('deletes an account without a sign-in with the cookie or the key', async () => {
  await call('POST', '/v1/session');
  h.clock.now += DAY;
  expect((await call('DELETE', '/v1/account')).status).toBe(204);
  const { apiKey } = await h.service.createAccount('192.0.2.7');
  const withKey = { authorization: `Bearer ${apiKey}` };
  expect((await call('DELETE', '/v1/account', undefined, withKey)).status).toBe(204);
});

it('makes accounts for scripts, but not for other sites', async () => {
  const origin = { origin: 'https://example.com' };
  expect(await call('POST', '/v1/accounts', undefined, origin)).toMatchObject(
    refused(403, 'wrong_origin'),
  );
  expect((await app.request('/v1/accounts', { method: 'POST' })).status).toBe(201);
});

it('signs out everywhere', async () => {
  await call('POST', '/v1/session');
  const device = await save();
  const first = cookie;
  cookie = '';
  const { body: options } = await call('POST', '/v1/session/sign-in/options');
  await call('POST', '/v1/session/sign-in', device.get(options));
  expect((await session()).account).not.toBeNull();
  expect((await call('DELETE', '/v1/session?everywhere=true')).status).toBe(204);
  cookie = first;
  expect((await session()).account).toBeNull();
});

it('only moves accounts into the one that the page shows', async () => {
  const old = await h.service.createAccount('192.0.2.7');
  const move = async (id: string) =>
    call('POST', '/v1/session/exchange', { keys: [old.apiKey], move: true }, { 'x-account': id });
  // The page shows an account, but none is open.
  expect(await move('acc_other')).toMatchObject(refused(409, 'other_account'));
  expect(setCookie).toBeNull();
  await call('POST', '/v1/session');
  const { id } = (await session()).account;
  for (const shown of ['acc_other', '']) {
    expect(await move(shown)).toMatchObject(refused(409, 'other_account'));
  }
  expect(await h.store.isClosed(old.account.id)).toBe(false);
  // Without moving anything, nobody has to say so.
  const look = { keys: [old.apiKey] };
  const asked = await call('POST', '/v1/session/exchange', look, { 'x-account': '' });
  expect(asked.body.others).toEqual([0]);
  expect((await move(id)).status).toBe(200);
  expect(await h.store.currentAccount(old.account.id)).toBe(id);
});

it('replaces a key at once, or leaves the old one', async () => {
  await call('POST', '/v1/session');
  await save();
  const old = (await call('POST', '/v1/session/key')).body.apiKey;
  expect(await call('POST', '/v1/session/key')).toMatchObject(refused(409, 'conflict'));
  h.clock.now += 11 * 60 * 1000;
  const late = await call('POST', '/v1/session/key?replace=true');
  expect(late).toMatchObject(refused(403, 'confirm_first'));
  const { id } = (await session()).account;
  expect((await h.service.authenticate(old)).id).toBe(id);
  h.clock.now -= 11 * 60 * 1000;
  const { status, body } = await call('POST', '/v1/session/key?replace=true');
  expect(status).toBe(201);
  expect((await h.service.authenticate(body.apiKey)).id).toBe(id);
  await expect(h.service.authenticate(old)).rejects.toThrow('Unknown');
});

it('says whether what someone paid for is in this account', async () => {
  await call('POST', '/v1/session');
  const { account } = await session();
  const asked = async (id: string) => (await call('GET', `/v1/session?buyer=${id}`)).body.isBuyer;
  expect([await asked(account.id), await asked('acc_other')]).toEqual([true, false]);
  expect(await session()).not.toHaveProperty('isBuyer');
});

it('keeps what the cookie gives access to out of caches', async () => {
  await call('POST', '/v1/session');
  for (const path of ['/v1/account', '/v1/renders']) {
    expect((await call('GET', path)).headers.get('cache-control')).toBe('no-store');
  }
});

it('lets one address try to sign in only so often', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(DAY);
  const { service, signIn } = h;
  app = createApp({ service, signIn, clientIp: () => 'x', log: () => {} });
  try {
    const sign = async (path: string) => (await call('POST', `/v1/session/${path}`, {})).status;
    for (let i = 0; i < SIGN_INS_PER_MINUTE; i++) expect(await sign('sign-in')).toBe(400);
    const paths = ['exchange', 'passkeys', 'passkeys/options', 'sign-in', 'sign-in/options'];
    for (const path of [...paths, 'google']) expect(await sign(path)).toBe(429);
    // The page can't tell from the status whether this is for a minute or a day.
    const refused = await call('POST', '/v1/session/sign-in', {});
    expect(refused.headers.get('retry-after')).toBe('60');
    expect((await call('GET', '/v1/session')).status).toBe(200);
    clock.mockReturnValue(DAY + 60_000);
    h.clock.now += 60_000;
    expect(await sign('sign-in')).toBe(400);
  } finally {
    clock.mockRestore();
  }
});

it('exchanges keys, and makes and revokes one', async () => {
  const { apiKey, account } = await h.service.createAccount('192.0.2.7');
  const keys = [apiKey, 'pm_unknown'];
  const answer = await call('POST', '/v1/session/exchange', { keys });
  expect(answer.body).toEqual({
    ...{ unknown: [1], others: [], needsSignIn: [], forScripts: [] },
    opened: account.id,
  });
  expect(answer.headers.get('cache-control')).toBe('no-store');
  expect(await session()).toMatchObject({ account: { id: account.id }, hasKey: true });
  expect((await call('DELETE', '/v1/session/key')).status).toBe(204);
  await expect(h.service.authenticate(apiKey)).rejects.toThrow();
  const { body } = await call('POST', '/v1/session/key');
  expect((await h.service.authenticate(body.apiKey)).id).toBe(account.id);
});

describe('Google', () => {
  it('leads back to the page, signed in or with a problem', async () => {
    const { body } = await call('POST', '/v1/session/google');
    const back = (await fetch(body.url, { redirect: 'manual' })).headers.get('location') ?? '';
    const other = cookie;
    cookie = '';
    const stranger = await call('GET', back);
    expect(stranger.headers.get('location')).toBe('/?problem=sign_in_failed');
    expect(setCookie).toBeNull();
    cookie = other;
    const answer = await call('GET', `${back}&scope=openid`);
    expect([answer.status, answer.headers.get('location')]).toEqual([302, '/?signed-in']);
    expect((await session()).signIns).toMatchObject([{ id: 'google', provider: 'google' }]);
    const denied = await call('GET', '/v1/session/google/callback?error=access_denied');
    expect(denied.headers.get('location')).toBe('/?problem=sign_in_failed');
  });

  it('is not there without its settings', async () => {
    await stop();
    await start(HTTPS, false);
    expect((await session()).google).toBe(false);
    expect(await call('POST', '/v1/session/google')).toMatchObject(refused(404, 'not_found'));
  });

  it('says so when it cannot be reached', async () => {
    await provider.close();
    expect(await call('POST', '/v1/session/google')).toMatchObject(refused(401, 'sign_in_failed'));
    expect((await session()).account).toBeNull();
  });
});

it('counts sign-ins toward the limit of requests, and keeps them out of the API guide', async () => {
  const { service, signIn } = h;
  const options = { service, signIn, clientIp: () => 'x', log: () => {}, requestsPerMinute: 2 };
  app = createApp(options);
  for (const status of [200, 200, 429]) {
    const answer = await call('POST', '/v1/session/sign-in/options');
    expect(answer.status).toBe(status);
    expect(answer.headers.has('retry-after')).toBe(status === 429);
  }
  const { paths } = (await call('GET', '/openapi.json')).body;
  expect(Object.keys(paths).filter((path) => path.includes('session'))).toEqual([]);
});
