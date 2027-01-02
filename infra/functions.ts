import * as AWS from '@alchemy.run/aws';
import * as Output from 'alchemy/Output';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import { ALL_METHODS, BEHAVIOR_DEFAULTS } from './api.ts';
import { SECRETS_OF, secretName, secretsPath } from './secrets.ts';
import type { Settings } from './settings.ts';
import {
  customerBucketName,
  functionNames,
  LOGINS,
  listenerArn,
  queueName,
  STAGES,
  type Stage,
  siteUrl,
  tagsFor,
} from './stage.ts';
import { RATE_LIMIT, ROLES, type Role } from './watcher/decide.ts';

/** Made by `infra/package.ts`. */
const PACKAGE = './dist/api/index.mjs';
/** Where Lambda puts it. */
const DATA_DIR = '/var/task/data';
/** The lowest that AWS takes. Two that are busy all day cost what docs/HOSTING.md says, before the watcher acts. */
const MAX_ENVIRONMENTS = 2;
/**
 * What everyone can use up together, see the README. The beta has nothing for sale. A month has room for 30 full days,
 * and a day for watching each of its videos once in 720p, or about half of them in 1080p.
 */
const LIMITS = {
  STARTING_CREDITS: '5',
  MAX_RENDERS_PER_DAY: '50',
  MAX_RENDERS_PER_MONTH: '1500',
  MAX_STORED_GB: '40',
  MAX_DOWNLOAD_GB_PER_DAY: '10',
  MAX_QUALITY: '4k',
  // The worker has no graphics card yet, and a song of four minutes takes about 17 minutes,
  // longer when the computer is busy.
  MAX_4K_PER_DAY: '3',
};

export interface FunctionsOptions {
  stage: Stage;
  settings: Settings;
  /** The commit that is deployed, for the health check. */
  commit: string;
  /** Names this deploy. */
  deploy: string;
  /** What CloudFront calls the site. Not known before the first deploy, which nobody can reach yet. */
  address?: string | undefined;
  /** Those that are turned off, and stay off. */
  off: readonly Role[];
  database: AWS.DSQL.Cluster;
  queue: AWS.SQS.Queue;
  downloadsKeyId: AWS.CloudFront.PublicKey['publicKeyId'];
}

type Statement = { Effect: 'Allow'; Action: string[]; Resource: string[] };

/** What each function may do, besides writing its log. Nothing in here is for both by accident. */
export function rightsOf(
  role: Role,
  { stage, settings }: Pick<FunctionsOptions, 'stage' | 'settings'>,
) {
  const { SITE_AWS_ACCOUNT_ID: account, SITE_AWS_REGION: region } = settings;
  const bucket = `arn:aws:s3:::${customerBucketName(stage, { account, region })}`;
  const allow = (Action: string[], ...Resource: string[]): Statement => ({
    ...{ Effect: 'Allow', Action, Resource },
  });
  const files =
    role === 'public'
      ? [
          // CloudFront puts songs there.
          allow(['s3:GetObject', 's3:DeleteObject'], `${bucket}/uploads/*`),
          // Only the worker makes videos, with links from the back.
          allow(['s3:GetObject', 's3:DeleteObject'], `${bucket}/videos/*`),
        ]
      : [
          allow(
            ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
            ...[`${bucket}/uploads/*`, `${bucket}/videos/*`],
          ),
          // Says whose files these are, see `docs/OPERATIONS.md`.
          allow(['s3:GetObject', 's3:PutObject'], `${bucket}/database-name`),
        ];
  return [
    ...files,
    // Without it, a file that isn't there is a 403.
    allow(['s3:ListBucket'], bucket),
    allow(['sqs:SendMessage'], `arn:aws:sqs:${region}:${account}:${queueName(stage)}`),
    allow(
      // The key that they are encrypted with is AWS's own. It works through this for everyone who has the right.
      ['ssm:GetParameter'],
      ...SECRETS_OF[role].map(
        (secret) => `arn:aws:ssm:${region}:${account}:parameter${secretName(stage, secret)}`,
      ),
    ),
    ...(role === 'back' ? [allow(['sts:AssumeRole'], listenerArn(stage, account))] : []),
  ];
}

/** The same code twice, so that a rush of visitors doesn't stop videos in the making. */
export const createFunctions = (options: FunctionsOptions) =>
  Effect.gen(function* () {
    const { stage, settings, commit, deploy, address, off, database, queue, downloadsKeyId } =
      options;
    const { SITE_AWS_ACCOUNT_ID: account, SITE_AWS_REGION: region } = settings;
    const url = siteUrl(address ?? 'not-yet.invalid', STAGES[stage].domain);
    const make = (
      role: Role,
      id: string,
      more: { timeout: Duration.Duration; description?: Output.Output<string> },
    ) =>
      Effect.gen(function* () {
        const made = yield* AWS.Lambda.WebFunction(id, {
          functionName: functionNames(stage)[role],
          main: PACKAGE,
          // It is laid out like the repository, with its packages.
          bundle: false,
          // Only CloudFront gets in. The firewall and the signed `X-Forwarded-For` depend on that.
          authType: 'IamAuth',
          maxEnvironments: MAX_ENVIRONMENTS,
          // Without a number, a deploy would remove a limit of 0 that the watcher has set.
          rateLimit: off.includes(role) ? 0 : RATE_LIMIT,
          env: {
            ...LIMITS,
            ROLE: role,
            PUBLIC_URL: url,
            // CloudFront adds the visitor to `X-Forwarded-For`, and Lambda adds CloudFront.
            PROXIES: '2',
            COMMIT: commit,
            // Alchemy only looks at what has changed. Without this, it would leave a function alone that went back to
            // the version before, when the same commit is deployed again.
            DEPLOY: deploy,
            DATA_DIR,
            DATABASE_URL: Output.interpolate`postgres://${LOGINS[role]}@${database.endpoint}/postgres`,
            // Only where they are. As settings, everyone who can look at the function could read them.
            SECRETS_PATH: secretsPath(stage),
            S3_BUCKET: customerBucketName(stage, { account, region }),
            DOWNLOADS_URL: url,
            DOWNLOADS_KEY_ID: downloadsKeyId,
            QUEUE_URL: queue.queueUrl,
            QUEUE_LISTENER_ROLE: listenerArn(stage, account),
          },
          tags: tagsFor(stage, 'api'),
          ...more,
        });
        yield* made.bind(`${id}Rights`, {
          policyStatements: [
            ...rightsOf(role, options),
            // Never `DbConnectAdmin`, which can change tables and rights. Only a deploy signs in with that.
            { Effect: 'Allow', Action: ['dsql:DbConnect'], Resource: [database.clusterArn] },
          ],
        });
        return made;
      });
    // A clean-up may go on after whoever asked for it has given up waiting.
    const back = yield* make('back', 'Back', { timeout: Duration.minutes(5) });
    const visitors = yield* make('public', 'Public', {
      timeout: Duration.seconds(30),
      // This also makes Alchemy wait for the back.
      description: Output.interpolate`Goes with ${back.revisionId} of the back`,
    });
    return { public: visitors, back } satisfies Record<Role, AWS.Lambda.WebFunction>;
  });
export type Functions = Effect.Success<ReturnType<typeof createFunctions>>;

export const functionOrigins = (functions: Functions) =>
  ROLES.map((role) => ({ id: role, webFunction: functions[role] }));

/** The order counts: CloudFront takes the first that fits. */
export const functionBehaviors = (
  [
    ['/v1/back/*', 'back'],
    ['/v1/*', 'public'],
    ['/mcp', 'public'],
  ] as const
).map(([pathPattern, targetOriginId]) => ({
  ...BEHAVIOR_DEFAULTS,
  pathPattern,
  targetOriginId,
  viewerProtocolPolicy: 'https-only' as const,
  allowedMethods: ALL_METHODS,
  cachedMethods: ['GET' as const, 'HEAD' as const],
  // CloudFront can't, for what it doesn't keep.
  compress: false,
  cachePolicyId: AWS.CloudFront.MANAGED_CACHING_DISABLED_POLICY_ID,
  // Everything except `Host`, by which Lambda finds the function. With `Authorization`: a deploy checks that.
  originRequestPolicyId: AWS.CloudFront.MANAGED_ALL_VIEWER_EXCEPT_HOST_HEADER_POLICY_ID,
}));
