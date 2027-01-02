import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import { renderSpecSchema } from './render/spec.ts';

const flag = z.stringbool().default(false);

/** Goes into a header, so it can't have spaces or line breaks. */
export const tokenSchema = z
  .string()
  .regex(/^[\x21-\x7e]{32,}$/, 'Needs 32 or more letters, digits or signs, without spaces');

const envSchema = z.object({
  /** Which address to listen on. 0.0.0.0 is all of them, for when a proxy reaches it from outside. */
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().default(8080),
  /** Lambda says this way where it wants the server to listen, as `host:port`. */
  AWS_LAMBDA_HTTP_ENDPOINT: z
    .string()
    .regex(/^.+:\d+$/)
    .optional(),
  /**
   * On Lambda, one function is for visitors, and one for Stripe, the worker and schedules, under /v1/back/. Neither
   * renders, and nothing runs in them between requests. Without it, this process does everything.
   */
  ROLE: z.enum(['public', 'back']).optional(),
  /** What links in responses start with. */
  PUBLIC_URL: z.url().optional(),
  /** Uploads, videos, presets and the database, unless that has an address. */
  DATA_DIR: z.string().default('data'),
  /**
   * A Postgres server or an Aurora DSQL cluster to use instead of a database in DATA_DIR. Several
   * copies of the service can share one.
   */
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }).optional(),
  /** Shown by /v1/back/health. Without it, git is asked. */
  COMMIT: z.string().optional(),
  RENDERER_IMAGE: z.string().default('projectm-renderer'),
  RENDERER_CPUS: z.coerce.number().positive().optional(),
  RENDERER_GPU: flag,
  /**
   * Signs file links and scrambles addresses. Without it, links stop working and the limits per
   * address start again when the server restarts, so a public one needs it.
   */
  LINK_SECRET: z.string().min(32).optional(),
  /**
   * How many proxies of ours a request passes, each adding to X-Forwarded-For. 1 for a load
   * balancer, 2 for a CDN in front of one. Then nobody may be able to go around them.
   */
  PROXIES: z.coerce.number().int().min(0).default(0),
  /** `fake` gives credits away on a pretend payment page, so it only works on this machine. `stripe` needs the two keys below. */
  PAYMENTS: z.enum(['off', 'fake', 'stripe']).default('off'),
  STRIPE_SECRET_KEY: z.string().startsWith('sk_').optional(),
  STRIPE_WEBHOOK_SECRET: z.string().startsWith('whsec_').optional(),
  /** Shows "Continue with Google". docs/OPERATIONS.md says where to get these. */
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  /** Free credits for new accounts, once a day per address. For previews, so not together with Stripe. */
  STARTING_CREDITS: z.coerce.number().int().min(0).default(0),
  /** The best quality on offer, for a worker that is too slow for more. */
  MAX_QUALITY: renderSpecSchema.shape.quality.default('4k'),
  /**
   * Everyone's videos in 4K together, in any 24 hours. With this, those are also at most 5 minutes long, at 30 frames
   * per second, and kept for 3 days.
   */
  MAX_4K_PER_DAY: z.coerce.number().int().min(1).optional(),
  /** Everyone's renders together, in any 24 hours. Set this wherever rendering costs money. */
  MAX_RENDERS_PER_DAY: z.coerce.number().int().min(0).optional(),
  /** The same for a calendar month in UTC. */
  MAX_RENDERS_PER_MONTH: z.coerce.number().int().min(0).optional(),
  /** All finished videos together, until they expire or are deleted. */
  MAX_STORED_GB: z.coerce.number().min(0).optional(),
  /** The same for one account. A tenth of MAX_STORED_GB if not set. */
  MAX_STORED_GB_PER_ACCOUNT: z.coerce.number().min(0).optional(),
  /**
   * Leaves rendering to a worker on another machine that knows this token, see `pnpm worker`.
   * Without it, this process renders.
   */
  WORKER_TOKEN: tokenSchema.optional(),
  /** Lets a schedule outside clean up and pause, see `src/api/operator.ts`. */
  OPERATOR_TOKEN: tokenSchema.optional(),
  /**
   * Keeps songs and videos in this bucket of S3 and not in DATA_DIR. Downloads go through CloudFront, which
   * needs its address, the id of a public key it knows, and the private one in PEM.
   */
  S3_BUCKET: z.string().optional(),
  DOWNLOADS_URL: z.url({ protocol: /^https$/ }).optional(),
  DOWNLOADS_KEY_ID: z.string().optional(),
  DOWNLOADS_PRIVATE_KEY: z.string().startsWith('-----BEGIN').optional(),
  /** An SQS queue that tells the worker about new videos, and the role that lets it listen there. */
  QUEUE_URL: z.url().optional(),
  QUEUE_LISTENER_ROLE: z.string().startsWith('arn:').optional(),
  /** Something that plays AWS, for tests. */
  AWS_ENDPOINT_URL: z.url().optional(),
  /** Lets a public service render with a Docker that runs as root. Not for songs from strangers. */
  ALLOW_ROOT_DOCKER: z.stringbool().default(false),
  /** Everything that is sent, the website included. Set this wherever sending data costs money. */
  MAX_DOWNLOAD_GB_PER_DAY: z.coerce.number().min(0).optional(),
  /** What the videos of one account may take of that. By default, a tenth of it. */
  MAX_DOWNLOAD_GB_PER_DAY_PER_ACCOUNT: z.coerce.number().min(0).optional(),
  /** What may go to one address. By default, a fifth of it. */
  MAX_DOWNLOAD_GB_PER_DAY_PER_NETWORK: z.coerce.number().min(0).optional(),
});

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const LISTEN_LOCAL = ['localhost', '127.0.0.1', '::1'];
/** What others can use up. On a public address, no limit has to be a decision. */
const COST_LIMITS = [
  ...['MAX_RENDERS_PER_DAY', 'MAX_RENDERS_PER_MONTH'],
  ...['MAX_DOWNLOAD_GB_PER_DAY', 'MAX_STORED_GB'],
] as const;
export const isLocal = (url: string) => LOCAL_HOSTS.includes(new URL(url).hostname);

/** `NAME=` in an env file means that it isn't set. As a number it would be 0. */
const withoutEmpty = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(Object.entries(env).filter(([, value]) => value?.trim()));

/** For scripts that only work with the files, so that they run without the other settings. */
export function dataDirOf(env: NodeJS.ProcessEnv): string {
  return resolve(envSchema.pick({ DATA_DIR: true }).parse(withoutEmpty(env)).DATA_DIR);
}

/** Where the database is. Also for scripts that don't need the other settings. */
export function databaseOf(env: NodeJS.ProcessEnv): { url: string | undefined; dataDir: string } {
  const { DATABASE_URL: url } = envSchema.pick({ DATABASE_URL: true }).parse(withoutEmpty(env));
  return { url, dataDir: dataDirOf(env) };
}

function listenOn({
  AWS_LAMBDA_HTTP_ENDPOINT: endpoint,
  HOST: host,
  PORT: port,
}: z.output<typeof envSchema>) {
  if (!endpoint) return { host, port };
  const at = endpoint.lastIndexOf(':');
  // An IPv6 address has brackets there.
  return {
    host: endpoint.slice(0, at).replace(/^\[|\]$/g, ''),
    port: Number(endpoint.slice(at + 1)),
  };
}

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv) {
  const values = envSchema.parse(withoutEmpty(env));
  const { STRIPE_SECRET_KEY: secretKey, STRIPE_WEBHOOK_SECRET: webhookSecret } = values;
  if (values.PAYMENTS === 'stripe' && !(secretKey && webhookSecret)) {
    throw new Error('PAYMENTS=stripe needs STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET');
  }
  if (values.PAYMENTS === 'stripe' && values.STARTING_CREDITS > 0) {
    throw new Error('PAYMENTS=stripe sells credits, so STARTING_CREDITS has to be 0');
  }
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } = values;
  if (Boolean(clientId) !== Boolean(clientSecret)) {
    throw new Error('Signing in with Google needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET');
  }
  const endpoint = values.AWS_ENDPOINT_URL;
  const { S3_BUCKET: name, DOWNLOADS_URL: url } = values;
  const { DOWNLOADS_KEY_ID: keyPairId, DOWNLOADS_PRIVATE_KEY: privateKey } = values;
  const bucket =
    name && url && keyPairId && privateKey
      ? { name, downloads: { url, keyPairId, privateKey }, endpoint }
      : undefined;
  if (!bucket && (name || url || keyPairId || privateKey)) {
    const names = 'S3_BUCKET, DOWNLOADS_URL, DOWNLOADS_KEY_ID and DOWNLOADS_PRIVATE_KEY';
    throw new Error(`Files in S3 need all of ${names}`);
  }
  const { QUEUE_URL: queueUrl, QUEUE_LISTENER_ROLE: listenerRole } = values;
  const queue = queueUrl && listenerRole ? { url: queueUrl, listenerRole, endpoint } : undefined;
  if (!queue && (queueUrl || listenerRole)) {
    throw new Error('Calling the worker needs QUEUE_URL and QUEUE_LISTENER_ROLE');
  }
  const isWorkerElsewhere = Boolean(values.WORKER_TOKEN || values.ROLE);
  if ((bucket || queue) && !isWorkerElsewhere) {
    throw new Error(
      'S3_BUCKET and QUEUE_URL are for a worker on another machine: set WORKER_TOKEN',
    );
  }
  if (values.OPERATOR_TOKEN && values.OPERATOR_TOKEN === values.WORKER_TOKEN) {
    throw new Error('OPERATOR_TOKEN and WORKER_TOKEN have to be different');
  }
  if (values.ROLE) {
    const tokens = ['WORKER_TOKEN', 'OPERATOR_TOKEN'] as const;
    const needed = ['DATABASE_URL', 'LINK_SECRET', 'S3_BUCKET'] as const;
    const missing = [...needed, ...(values.ROLE === 'back' ? tokens : [])].filter(
      (name) => !values[name],
    );
    if (missing.length > 0) throw new Error(`ROLE=${values.ROLE} needs ${missing.join(', ')}`);
    // What visitors talk to shouldn't know them.
    if (values.ROLE === 'public' && tokens.some((name) => values[name])) {
      throw new Error(`Only ROLE=back takes ${tokens.join(' and ')}`);
    }
  }
  const { host, port } = listenOn(values);
  const publicUrl = values.PUBLIC_URL ?? `http://localhost:${port}`;
  const isPublic = !isLocal(publicUrl);
  if (isPublic && values.PAYMENTS === 'fake') {
    throw new Error('PAYMENTS=fake gives credits away, so it needs a PUBLIC_URL on localhost');
  }
  if (isPublic && !values.LINK_SECRET) {
    throw new Error('A public PUBLIC_URL needs a LINK_SECRET of at least 32 characters');
  }
  const isReachable = isPublic || !LISTEN_LOCAL.includes(host);
  const missing = COST_LIMITS.filter((name) => values[name] === undefined);
  if (isReachable && missing.length > 0) {
    const why = 'A service that other machines can reach, by its PUBLIC_URL or HOST,';
    throw new Error(`${why} needs ${missing.join(', ')}. The README has numbers to start with`);
  }
  const total = values.MAX_DOWNLOAD_GB_PER_DAY ?? Number.POSITIVE_INFINITY;
  const stored = values.MAX_STORED_GB ?? Number.POSITIVE_INFINITY;
  return {
    role: values.ROLE,
    payments: values.PAYMENTS,
    stripe: secretKey && webhookSecret ? { secretKey, webhookSecret } : undefined,
    google: clientId && clientSecret ? { clientId, clientSecret } : undefined,
    host,
    port,
    publicUrl,
    dataDir: dataDirOf(env),
    database: databaseOf(env),
    commit: values.COMMIT,
    renderer: {
      image: values.RENDERER_IMAGE,
      gpu: values.RENDERER_GPU,
      rootlessOnly: isReachable && !values.ALLOW_ROOT_DOCKER,
      ...(values.RENDERER_CPUS ? { cpus: values.RENDERER_CPUS } : {}),
    },
    isWorkerElsewhere,
    workerToken: values.WORKER_TOKEN,
    operatorToken: values.OPERATOR_TOKEN,
    bucket,
    queue,
    linkSecret: values.LINK_SECRET ?? randomBytes(32).toString('hex'),
    proxies: values.PROXIES,
    startingCredits: values.STARTING_CREDITS,
    maxQuality: values.MAX_QUALITY,
    renderLimits: {
      perDay: values.MAX_RENDERS_PER_DAY,
      perDayIn4k: values.MAX_4K_PER_DAY,
      perMonth: values.MAX_RENDERS_PER_MONTH,
      storedBytes: stored * 1e9,
      storedBytesPerAccount: (values.MAX_STORED_GB_PER_ACCOUNT ?? stored / 10) * 1e9,
    },
    downloadLimits: {
      total: total * 1e9,
      perAccount: (values.MAX_DOWNLOAD_GB_PER_DAY_PER_ACCOUNT ?? total / 10) * 1e9,
      perNetwork: (values.MAX_DOWNLOAD_GB_PER_DAY_PER_NETWORK ?? total / 5) * 1e9,
    },
  };
}
