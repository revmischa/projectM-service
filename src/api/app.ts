import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createMiddleware } from 'hono/factory';
import { HTTPException } from 'hono/http-exception';
import { secureHeaders } from 'hono/secure-headers';
import { addDetails, type Log } from '../log.ts';
import { CREDIT_PACK, type Payments } from '../payments/payments.ts';
import { MinuteLimitError, ServiceError } from '../service/errors.ts';
import type { RenderService } from '../service/service.ts';
import type { SignIn } from '../service/sign-in.ts';
import type { Account } from '../service/store.ts';
import { requestLimit } from './client.ts';
import { type DownloadEnv, Downloads } from './downloads.ts';
import { llmsTxt } from './llms.ts';
import { handleMcp } from './mcp.ts';
import { RequestLog, routeOf } from './request-log.ts';
import { HangUp, hangUp, limitRequests, type RequestLimitOptions } from './requests.ts';
import {
  accountSchema,
  checkoutSchema,
  createRenderSchema,
  createUploadSchema,
  errorSchema,
  newAccountSchema,
  offerSchema,
  presetQuerySchema,
  presetViewSchema,
  renderSchema,
  retrySchema,
  toAccountView,
  toOffer,
  toPresetView,
  toRenderView,
  toRenderViews,
  toUploadView,
  uploadSchema,
} from './schemas.ts';
import {
  addSessionRoutes,
  checkForeignOrigin,
  checkOrigin,
  checkShown,
  sessionCookie,
} from './session.ts';

export interface AppOptions extends RequestLimitOptions {
  service: RenderService;
  signIn: SignIn;
  /** Left out if nothing is for sale. */
  payments?: Payments;
  log: Log;
  requestLog?: RequestLog;
  requestsPerMinute?: number;
  /** Which half of the paths to answer. Without it, all of them. */
  role?: 'public' | 'back' | undefined;
  /** Counts everything that is sent. By default there is only a limit on copies of a video. */
  downloads?: Downloads;
  /** Where files are, if that isn't here. The page sends songs there and plays videos from there. */
  fileOrigins?: string[];
}

/** To the API. Enough for a page that polls five videos and searches presets at the same time. */
const CALLS_PER_MINUTE = 600;

/** `session` is only there for the website, which has a cookie instead of a key. */
type Env = DownloadEnv & { Variables: { account: Account; session?: string | undefined } };

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  content: { 'application/json': { schema } },
  description,
});
const body = <T extends z.ZodType>(schema: T) => ({
  body: { content: { 'application/json': { schema } }, required: true },
});
const errors = { default: json(errorSchema, 'Something went wrong, see `error.code`') };
const security = [{ apiKey: [] }];
const idParam = { params: z.object({ id: z.string() }) };
const idempotency = z.object({
  'idempotency-key': z.string().min(1).max(200).optional().openapi({
    description:
      'Any unique text. Repeating a request with the same key returns the first render. With a different request it is refused, as `idempotency_key_reused`',
  }),
});

const routes = {
  offer: createRoute({
    method: 'get',
    path: '/v1/offer',
    summary: 'Limits, prices, and what a new account gets',
    responses: { 200: json(offerSchema, 'The offer'), ...errors },
  }),
  createAccount: createRoute({
    method: 'post',
    path: '/v1/accounts',
    summary: 'Create an account and get an API key',
    responses: { 201: json(newAccountSchema, 'The account and its key'), ...errors },
  }),
  account: createRoute({
    method: 'get',
    path: '/v1/account',
    summary: 'Credits and free renders left',
    security,
    responses: { 200: json(accountSchema, 'The account'), ...errors },
  }),
  createUpload: createRoute({
    method: 'post',
    path: '/v1/uploads',
    summary: 'Get a URL to upload an audio file to',
    description:
      'PUT the file there as the raw body, with its size as `Content-Length`. It is refused with another size, or in chunks',
    security,
    request: body(createUploadSchema),
    responses: { 201: json(uploadSchema, 'Where to PUT the file'), ...errors },
  }),
  deleteAccount: createRoute({
    method: 'delete',
    path: '/v1/account',
    summary: 'Delete all your files and videos, the key and every way to sign in',
    description:
      'Cannot be undone. Credits that are left are lost. If the account has a sign-in, this only works on the website',
    security,
    responses: { 204: { description: 'Deleted' }, ...errors },
  }),
  deleteUpload: createRoute({
    method: 'delete',
    path: '/v1/uploads/{id}',
    summary: 'Delete an uploaded file now',
    security,
    request: idParam,
    responses: { 204: { description: 'Deleted' }, ...errors },
  }),
  createRender: createRoute({
    method: 'post',
    path: '/v1/renders',
    summary: 'Start making a video',
    security,
    request: { headers: idempotency, ...body(createRenderSchema) },
    responses: { 202: json(renderSchema, 'Queued'), ...errors },
  }),
  listRenders: createRoute({
    method: 'get',
    path: '/v1/renders',
    summary: 'Your latest 50 videos',
    security,
    responses: {
      200: json(z.object({ renders: z.array(renderSchema) }), 'Newest first'),
      ...errors,
    },
  }),
  getRender: createRoute({
    method: 'get',
    path: '/v1/renders/{id}',
    summary: 'Check on a video',
    security,
    request: idParam,
    responses: { 200: json(renderSchema, 'The render'), ...errors },
  }),
  frame: createRoute({
    method: 'get',
    path: '/v1/renders/{id}/frame.jpg',
    summary: 'See the part of a video that is being made, or its cover',
    security,
    request: idParam,
    responses: {
      200: {
        content: { 'image/jpeg': { schema: z.string().openapi({ format: 'binary' }) } },
        description: 'A small picture',
      },
      ...errors,
    },
  }),
  retryRender: createRoute({
    method: 'post',
    path: '/v1/renders/{id}/retry',
    summary: 'Make it again with some or all presets replaced',
    security,
    request: { ...idParam, headers: idempotency, ...body(retrySchema) },
    responses: { 202: json(renderSchema, 'The new render'), ...errors },
  }),
  deleteVideo: createRoute({
    method: 'delete',
    path: '/v1/renders/{id}',
    summary: 'Delete a video now, or cancel one that is waiting',
    security,
    request: idParam,
    responses: { 204: { description: 'Deleted' }, ...errors },
  }),
  checkout: createRoute({
    method: 'post',
    path: '/v1/checkout',
    summary: 'Buy credits',
    security,
    responses: { 201: json(checkoutSchema, 'A payment page for a person to open'), ...errors },
  }),
  presets: createRoute({
    method: 'get',
    path: '/v1/presets',
    summary: 'Search presets',
    request: { query: presetQuerySchema },
    responses: {
      200: json(
        z.object({ total: z.number().int(), presets: z.array(presetViewSchema) }),
        'Matching presets',
      ),
      ...errors,
    },
  }),
  categories: createRoute({
    method: 'get',
    path: '/v1/preset-categories',
    summary: 'Preset categories',
    responses: {
      200: json(
        z.object({ categories: z.array(z.object({ name: z.string(), count: z.number().int() })) }),
        'Every category',
      ),
      ...errors,
    },
  }),
};

export function createApp(options: AppOptions) {
  const { service, signIn, payments, clientIp, log, requestsPerMinute, fileOrigins = [] } = options;
  const countRequest = requestLimit(requestsPerMinute ?? CALLS_PER_MINUTE, options.now);
  const app = new OpenAPIHono<Env>({
    defaultHook: (result) => {
      if (!result.success) throw new ServiceError('invalid_request', z.prettifyError(result.error));
    },
  });
  app.use((options.requestLog ?? new RequestLog(log, options.now)).middleware());
  app.use(limitRequests(options));
  app.use(
    secureHeaders({
      crossOriginResourcePolicy: 'same-origin',
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        // The page looks at how long a song is before it uploads it.
        mediaSrc: ["'self'", 'blob:', ...fileOrigins],
        ...(fileOrigins.length > 0 ? { connectSrc: ["'self'", ...fileOrigins] } : {}),
        frameAncestors: ["'none'"],
      },
    }),
  );
  const { role } = options;
  if (role) {
    // Doesn't rely on what is in front to send each path to the right one.
    app.use(async (c, next) => {
      const { path } = c.req;
      const isBack = path.startsWith('/v1/back/');
      const isOurs = role === 'back' ? isBack : !isBack && /^\/(v1\/|mcp$)/.test(path);
      if (!isOurs) throw new ServiceError('not_found', 'No such page');
      await next();
    });
  }
  app.use((options.downloads ?? new Downloads()).middleware(clientIp));
  // Hono answers HEAD with the GET handler and forgets the body, which would leave its file open.
  app.use(async (c, next) => {
    await next();
    if (c.req.method === 'HEAD' && c.res.body) {
      await c.res.body.cancel();
      c.res = new Response(null, c.res);
    }
  });
  const limit = bodyLimit({
    maxSize: 1024 * 1024,
    onError: () => {
      throw new ServiceError('invalid_request', 'The request is too big');
    },
  });
  app.use('/v1/*', limit);
  for (const path of ['/v1/*', '/presets/*', '/mcp']) {
    app.use(path, async (c, next) => {
      const { path } = c.req;
      // A page of presets is 60 pictures, and a render shows a new one every few seconds. What is
      // under `back` isn't for people, and `limitRequests` is enough for it.
      const isFree = path.endsWith('.jpg') || path.startsWith('/v1/back/');
      if (!isFree) countRequest(clientIp(c));
      await next();
    });
  }
  app.use('/mcp', limit);
  app.onError((error, c) => {
    if (error instanceof HangUp) return hangUp(c);
    if (error instanceof ServiceError) {
      const { code, message, details, status } = error;
      if (error instanceof MinuteLimitError) {
        c.header('retry-after', String(error.retryAfterSeconds));
      }
      return c.json({ error: { code, message, ...(details ? { details } : {}) } }, status);
    }
    if (error instanceof HTTPException) {
      return c.json({ error: { code: 'invalid_request', message: error.message } }, error.status);
    }
    log('request failed', {
      ...{ level: 'error', route: routeOf(c), error: error.stack ?? String(error) },
    });
    return c.json(
      { error: { code: 'internal', message: 'Something went wrong on our side' } },
      500,
    );
  });
  app.notFound((c) =>
    c.json({ error: { code: 'not_found', message: 'No such page. See /openapi.json' } }, 404),
  );

  const cookie = sessionCookie(signIn);
  const authenticate = createMiddleware<Env>(async (c, next) => {
    const authorization = c.req.header('authorization');
    const key = /^Bearer (\S+)$/i.exec(authorization ?? '')?.[1];
    // The website has a cookie instead. Agents use /mcp, and they have a key.
    const token = authorization || c.req.path === '/mcp' ? undefined : cookie.get(c);
    const visitor = await signIn.account(token);
    if (visitor) {
      checkOrigin(c, signIn);
      addDetails({ accountId: visitor.id });
      c.set('account', visitor);
      c.set('session', token);
      c.header('cache-control', 'no-store');
      return next();
    }
    if (!key) {
      const message = 'Send your API key as "Authorization: Bearer <key>"';
      throw new ServiceError('unauthorized', message);
    }
    const account = await service.authenticate(key);
    addDetails({ accountId: account.id });
    c.set('account', account);
    await next();
  });
  for (const path of [
    '/v1/account',
    '/v1/checkout',
    '/v1/uploads',
    '/v1/uploads/*',
    '/v1/renders',
    '/v1/renders/*',
    '/mcp',
  ]) {
    app.use(path, authenticate);
  }

  // The validator takes a body of another type for an empty one, and would use the defaults.
  for (const path of ['/v1/renders', '/v1/renders/:id/retry']) {
    app.post(path, async (c, next) => {
      if (!/^application\/json\b/i.test(c.req.header('content-type') ?? '')) {
        throw new ServiceError('invalid_request', 'Send JSON, with content-type: application/json');
      }
      await next();
    });
  }

  const caller = (c: Context<Env>) => ({
    account: c.get('account'),
    ip: clientIp(c),
    idempotencyKey: c.req.header('idempotency-key'),
  });

  addSessionRoutes(app, { service, signIn, clientIp });
  app.openapi(routes.offer, async (c) => c.json(await toOffer(service, clientIp(c)), 200));
  app.openapi(routes.createAccount, async (c) => {
    checkForeignOrigin(c, signIn);
    const { account, apiKey } = await service.createAccount(clientIp(c));
    return c.json({ account: await toAccountView(service, account), apiKey }, 201);
  });
  app.openapi(routes.account, async (c) =>
    c.json(await toAccountView(service, c.get('account')), 200),
  );
  app.openapi(routes.deleteAccount, async (c) => {
    const token = c.get('session');
    if (token) {
      checkShown(c, c.get('account'));
      await signIn.checkConfirmed(token);
    }
    await service.deleteAccount(c.get('account'), { confirmed: token !== undefined });
    return c.body(null, 204);
  });
  app.openapi(routes.deleteUpload, async (c) => {
    await service.deleteUpload(c.get('account'), c.req.valid('param').id);
    return c.body(null, 204);
  });
  app.openapi(routes.createUpload, async (c) =>
    c.json(toUploadView(await service.createUpload(caller(c), c.req.valid('json').bytes)), 201),
  );
  app.openapi(routes.createRender, async (c) => {
    const { uploadId, presets: selection, ...spec } = c.req.valid('json');
    const render = await service.createRender(caller(c), { uploadId, spec, selection });
    return c.json(await toRenderView(service, render), 202);
  });
  app.openapi(routes.listRenders, async (c) => {
    const renders = await service.listRenders(c.get('account'), 50);
    return c.json({ renders: await toRenderViews(service, renders) }, 200);
  });
  app.openapi(routes.getRender, async (c) => {
    const render = await service.getRender(c.get('account'), c.req.valid('param').id);
    return c.json(await toRenderView(service, render), 200);
  });
  app.openapi(routes.frame, async (c) => {
    const { jpeg, isCover } = await service.frame(c.get('account'), c.req.valid('param').id);
    const headers = { 'content-type': 'image/jpeg', 'x-content-type-options': 'nosniff' };
    // A cover never changes, and the page asks for it on every visit.
    const cache = isCover ? 'private, max-age=3600' : 'no-store';
    return c.body(jpeg, 200, { ...headers, 'cache-control': cache });
  });
  app.openapi(routes.retryRender, async (c) => {
    const { id } = c.req.valid('param');
    const render = await service.retryRender(caller(c), id, c.req.valid('json'));
    return c.json(await toRenderView(service, render), 202);
  });
  app.openapi(routes.deleteVideo, async (c) => {
    await service.deleteVideo(c.get('account'), c.req.valid('param').id);
    return c.body(null, 204);
  });
  app.openapi(routes.checkout, async (c) => {
    if (!payments) {
      throw new ServiceError('payments_unavailable', 'Credits are not for sale at the moment');
    }
    const { url } = await payments.createCheckout(c.get('account').id);
    return c.json({ url, ...CREDIT_PACK }, 201);
  });
  app.post('/v1/back/webhooks/payments', async (c) => {
    const signature = c.req.header('stripe-signature') ?? '';
    // So that Stripe tries again and shows it, should this half miss the settings that the other one has.
    if (!payments) throw new ServiceError('payments_unavailable', 'Nothing is for sale here');
    const event = payments.readWebhook(await c.req.text(), signature);
    // It throws if the signature is wrong.
    c.set('isExempt', true);
    if (event) log('payment', { ...event, applied: await service.handlePayment(event) });
    return c.body(null, 204);
  });
  app.openapi(routes.presets, (c) => {
    const { category, search, ...page } = c.req.valid('query');
    const filter = { categories: category?.split(','), search };
    const { total, presets } = service.catalog.page(filter, page);
    return c.json({ total, presets: presets.map(toPresetView) }, 200);
  });
  app.openapi(routes.categories, (c) => c.json({ categories: service.catalog.categories() }, 200));

  app.openAPIRegistry.registerComponent('securitySchemes', 'apiKey', {
    type: 'http',
    scheme: 'bearer',
  });
  app.post('/mcp', async (c) =>
    handleMcp(c.req.raw, { service, log, caller: caller(c), ...(payments ? { payments } : {}) }),
  );
  // There are no sessions, so there is nothing to listen to or to end.
  app.all('/mcp', (c) => {
    const message = 'Only POST works here. There are no sessions';
    return c.json({ error: { code: 'invalid_request', message } }, 405, { allow: 'POST' });
  });
  app.doc31('/openapi.json', {
    openapi: '3.1.0',
    info: {
      title: 'Trackmelt',
      version: '1',
      description: 'Turns an audio file into a projectM music visualization video.',
    },
  });
  app.get('/llms.txt', (c) => c.text(llmsTxt(service)));
  return app;
}
