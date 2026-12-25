import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import { ServiceError } from '../service/errors.ts';
import type { RenderService } from '../service/service.ts';
import { SESSION_MS, type SignIn } from '../service/sign-in.ts';
import type { Account } from '../service/store.ts';
import { SIGN_INS_PER_MINUTE } from '../service/tiers.ts';
import { requestLimit } from './client.ts';
import {
  apiKeySchema,
  createKeyQuerySchema,
  errorSchema,
  exchangedSchema,
  googleAnswerSchema,
  googleQuerySchema,
  keysSchema,
  passkeyOptionsSchema,
  passkeyProofSchema,
  passkeySchema,
  sessionQuerySchema,
  sessionSchema,
  signInIdSchema,
  signInUrlSchema,
  signOutQuerySchema,
  toSessionView,
} from './schemas.ts';

export interface SessionOptions {
  service: RenderService;
  signIn: SignIn;
  clientIp: (c: Context) => string;
}

/** The cookie of the website. Scripts on the page can't read it. */
export function sessionCookie({ origin }: Pick<SignIn, 'origin'>) {
  const secure = origin.startsWith('https:');
  // Browsers only take a cookie with this prefix from this very host, over HTTPS.
  const name = secure ? '__Host-session' : 'session';
  const options = { path: '/', httpOnly: true, sameSite: 'Lax', secure } as const;
  return {
    get: (c: Context) => getCookie(c, name),
    set: (c: Context, token: string) =>
      setCookie(c, name, token, { ...options, maxAge: SESSION_MS / 1000 }),
    remove: (c: Context) => void deleteCookie(c, name, options),
  };
}

/** Scripts send no origin. Another site must not use up what an address of its visitors may do. */
export function checkForeignOrigin(c: Context, { origin }: Pick<SignIn, 'origin'>): void {
  if (c.req.header('origin') !== undefined) checkOrigin(c, { origin });
}

/** Browsers send cookies along with requests from other sites too, and say which site it was. */
export function checkOrigin(c: Context, { origin }: Pick<SignIn, 'origin'>): void {
  if (['GET', 'HEAD'].includes(c.req.method) || c.req.header('origin') === origin) return;
  throw new ServiceError('wrong_origin', `This only works on ${origin}`);
}

/**
 * Tabs share the cookie, so another one may have signed in to a different account. The page says
 * which one it shows, so that a permanent change can't end up in the other one.
 */
export function checkShown(c: Context, account: Account | undefined): void {
  if (!account || shownAccount(c) === account.id) return;
  refuseOther();
}

/** Empty if the page shows none. */
const shownAccount = (c: Context) => c.req.header('x-account') ?? '';

function refuseOther(): never {
  const message = 'Another account is open in this browser now. Nothing was changed';
  throw new ServiceError('other_account', message);
}

const json = <T>(schema: T, description: string) => ({
  content: { 'application/json': { schema } },
  description,
});
const body = <T>(schema: T) => ({
  body: { content: { 'application/json': { schema } }, required: true },
});
const errors = { default: json(errorSchema, 'Something went wrong, see `error.code`') };
const done = { 204: { description: 'Done' }, ...errors };
/** Only for our own page, so these aren't in the public description of the API. */
const hide = true;

const routes = {
  get: createRoute({
    ...{ method: 'get', path: '/v1/session', hide },
    request: { query: sessionQuerySchema },
    responses: { 200: json(sessionSchema, 'Who is here'), ...errors },
  }),
  start: createRoute({ ...{ method: 'post', path: '/v1/session', hide }, responses: done }),
  signOut: createRoute({
    ...{ method: 'delete', path: '/v1/session', hide },
    request: { query: signOutQuerySchema },
    responses: done,
  }),
  exchange: createRoute({
    ...{ method: 'post', path: '/v1/session/exchange', hide },
    request: body(keysSchema),
    responses: { 200: json(exchangedSchema, 'What became of the keys'), ...errors },
  }),
  startPasskey: createRoute({
    ...{ method: 'post', path: '/v1/session/passkeys/options', hide },
    responses: { 200: json(passkeyOptionsSchema, 'For navigator.credentials.create'), ...errors },
  }),
  addPasskey: createRoute({
    ...{ method: 'post', path: '/v1/session/passkeys', hide },
    request: body(passkeySchema),
    responses: done,
  }),
  startSignIn: createRoute({
    ...{ method: 'post', path: '/v1/session/sign-in/options', hide },
    responses: { 200: json(passkeyOptionsSchema, 'For navigator.credentials.get'), ...errors },
  }),
  signIn: createRoute({
    ...{ method: 'post', path: '/v1/session/sign-in', hide },
    request: body(passkeyProofSchema),
    responses: done,
  }),
  startGoogle: createRoute({
    ...{ method: 'post', path: '/v1/session/google', hide },
    request: { query: googleQuerySchema },
    responses: { 200: json(signInUrlSchema, 'Where to sign in'), ...errors },
  }),
  finishGoogle: createRoute({
    ...{ method: 'get', path: '/v1/session/google/callback', hide },
    request: { query: googleAnswerSchema },
    responses: { 302: { description: 'Back to the page' }, ...errors },
  }),
  removeSignIn: createRoute({
    ...{ method: 'delete', path: '/v1/session/sign-ins/{provider}/{id}', hide },
    request: { params: signInIdSchema },
    responses: done,
  }),
  createKey: createRoute({
    ...{ method: 'post', path: '/v1/session/key', hide },
    request: { query: createKeyQuerySchema },
    responses: { 201: json(apiKeySchema, 'The key'), ...errors },
  }),
  revokeKey: createRoute({
    ...{ method: 'delete', path: '/v1/session/key', hide },
    responses: done,
  }),
} as const;

/** Signing in on the website. Everything here goes by the cookie, never by an API key. */
export function addSessionRoutes(
  // biome-ignore lint/suspicious/noExplicitAny: works for any app
  app: OpenAPIHono<any>,
  { service, signIn, clientIp }: SessionOptions,
): void {
  const cookie = sessionCookie(signIn);
  const remember = (c: Context, token: string | undefined) => {
    if (token) cookie.set(c, token);
  };
  /** The token, for a permanent change. */
  const forChange = async (c: Context) => {
    const token = cookie.get(c);
    checkShown(c, await signIn.account(token));
    return token;
  };
  // Many refused ones don't get to the database, which counts for all copies.
  const countHere = requestLimit(SIGN_INS_PER_MINUTE);
  const limitTries = createMiddleware(async (c, next) => {
    countHere(clientIp(c));
    await signIn.countTry(clientIp(c));
    await next();
  });
  const protect = createMiddleware(async (c, next) => {
    checkOrigin(c, signIn);
    c.header('cache-control', 'no-store');
    await next();
  });
  app.use('/v1/session', protect);
  app.use('/v1/session/*', protect);
  for (const path of ['exchange', 'passkeys', 'passkeys/options', 'sign-in/options', 'sign-in']) {
    app.use(`/v1/session/${path}`, limitTries);
  }
  app.use('/v1/session/google', limitTries);

  app.openapi(routes.get, async (c) => {
    const token = cookie.get(c);
    if (token && (await signIn.renew(token))) cookie.set(c, token);
    const view = await toSessionView(service, signIn, await signIn.account(token));
    const { buyer } = c.req.valid('query');
    return c.json(buyer ? { ...view, isBuyer: await signIn.hasAccount(token, buyer) } : view, 200);
  });
  app.openapi(routes.start, async (c) => {
    remember(c, await signIn.start(cookie.get(c), clientIp(c)));
    return c.body(null, 204);
  });
  app.openapi(routes.signOut, async (c) => {
    const everywhere = c.req.valid('query').everywhere === 'true';
    await signIn.signOut(cookie.get(c), { everywhere });
    cookie.remove(c);
    return c.body(null, 204);
  });
  app.openapi(routes.exchange, async (c) => {
    const { keys, move } = c.req.valid('json');
    // What moves has to end up in the account that the page shows, or in a new session if it has none.
    const current = move ? await signIn.account(cookie.get(c)) : undefined;
    if (move && shownAccount(c) !== (current?.id ?? '')) refuseOther();
    const { token, ...result } = await signIn.exchangeKeys(cookie.get(c), keys, { move });
    remember(c, token);
    return c.json(result, 200);
  });
  app.openapi(routes.startPasskey, async (c) =>
    c.json({ ...(await signIn.startPasskey(await forChange(c))) }, 200),
  );
  app.openapi(routes.addPasskey, async (c) => {
    cookie.set(c, await signIn.addPasskey(await forChange(c), c.req.valid('json')));
    return c.body(null, 204);
  });
  app.openapi(routes.startSignIn, async (c) => {
    const { options, token } = await signIn.startSignIn(cookie.get(c));
    remember(c, token);
    return c.json({ ...options }, 200);
  });
  app.openapi(routes.signIn, async (c) => {
    cookie.set(c, await signIn.signIn(cookie.get(c), c.req.valid('json')));
    return c.body(null, 204);
  });
  app.openapi(routes.startGoogle, async (c) => {
    const link = c.req.valid('query').link === 'true';
    const { url, token } = await signIn.startGoogle(link ? await forChange(c) : cookie.get(c), {
      link,
    });
    remember(c, token);
    return c.json({ url }, 200);
  });
  // People see this one in their browser, so it always leads back to the page.
  app.openapi(routes.finishGoogle, async (c) => {
    try {
      cookie.set(c, await signIn.finishGoogle(cookie.get(c), c.req.valid('query'), clientIp(c)));
      return c.redirect('/?signed-in', 302);
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      return c.redirect(`/?problem=${error.code}`, 302);
    }
  });
  app.openapi(routes.removeSignIn, async (c) => {
    await signIn.remove(await forChange(c), c.req.valid('param'));
    return c.body(null, 204);
  });
  app.openapi(routes.createKey, async (c) => {
    const replace = c.req.valid('query').replace === 'true';
    return c.json({ apiKey: await signIn.createKey(await forChange(c), { replace }) }, 201);
  });
  app.openapi(routes.revokeKey, async (c) => {
    await signIn.revokeKey(await forChange(c));
    return c.body(null, 204);
  });
}
