import * as AWS from '@alchemy.run/aws';
import * as Output from 'alchemy/Output';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import { KEEP_UPLOAD_MS, PAID } from '../src/service/tiers.ts';
import { OURS, TROUBLES } from '../src/service/troubles.ts';
import { secretName, watcherStateName } from './secrets.ts';
import type { Settings } from './settings.ts';
import {
  APP,
  customerBucketName,
  functionNames,
  listenerName,
  queueName,
  STAGES,
  type Stage,
  siteUrl,
  tagsFor,
  uploadsQueueName,
} from './stage.ts';
import { RATE_LIMIT } from './watcher/decide.ts';
import { siteName } from './watcher/mails.ts';

/**
 * What the service needs, besides the two functions that it runs in, see `infra/functions.ts`: the database, the
 * queue, the bucket for customers, the key for links, and what watches the cost and the worker.
 */

/** AWS's own rule that never caches. Few people watch the same video, and a deleted one is gone at once. */
const NEVER_CACHE = '4135ea2d-6df8-44a3-9df3-4b5a84be39ad';

const DAY_MS = 24 * 60 * 60 * 1000;
/** The service deletes files when their time is up. This is for those that it forgot. */
const SPARE_DAYS = 7;
const FIVE_MINUTES = 5 * 60;
const WATCHER_PACKAGES = ['cloudwatch', 'lambda-web', 'sns', 'ssm'].map(
  (name) => `@aws-sdk/client-${name}`,
);

interface Place {
  stage: Stage;
  settings: Settings;
}
const placeOf = ({ SITE_AWS_ACCOUNT_ID: account, SITE_AWS_REGION: region }: Settings) => ({
  account,
  region,
});

/** The key that links to videos are signed with. CloudFront gets the public one. */
export const createLinkKeys = (publicKey: string) =>
  Effect.gen(function* () {
    const key = yield* AWS.CloudFront.PublicKey('DownloadsKey', { encodedKey: publicKey });
    const group = yield* AWS.CloudFront.KeyGroup('DownloadsKeys', { items: [key.publicKeyId] });
    return { keyId: key.publicKeyId, groupId: group.keyGroupId };
  });

/** The bucket for customers, as CloudFront sees it. */
export const createCustomerOrigin = ({ stage, settings }: Place) =>
  Effect.gen(function* () {
    const { account, region } = placeOf(settings);
    const access = yield* AWS.CloudFront.OriginAccessControl('CustomersAccess', {
      originType: 's3',
    });
    return {
      id: 'customers',
      domainName: `${customerBucketName(stage, { account, region })}.s3.${region}.amazonaws.com`,
      s3Origin: true as const,
      originAccessControlId: access.originAccessControlId,
    };
  });

/**
 * What a behavior has to say when it is added to a distribution that is there already, even if it's nothing. AWS
 * refuses it otherwise. Alchemy only fills these in for origins, and for behaviors that AWS knows.
 */
export const BEHAVIOR_DEFAULTS = {
  smoothStreaming: false,
  fieldLevelEncryptionId: '',
  grpcConfig: { enabled: false },
  trustedKeyGroups: [],
  trustedSigners: [],
  functionAssociations: [],
  lambdaFunctionAssociations: [],
};

export const ALL_METHODS = [
  ...(['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'] as const),
];

/** Videos, and songs that people send. Both only with a link that the service signed. */
export const videosBehavior = (
  groupId: AWS.CloudFront.KeyGroup['keyGroupId'],
  responseHeadersPolicyId: string,
  /** `infra/edge/customer.js` and `infra/edge/name.js` */
  { asked, name }: { asked: AWS.CloudFront.Function; name: AWS.CloudFront.Function },
) => ({
  ...BEHAVIOR_DEFAULTS,
  pathPattern: '/videos/*',
  targetOriginId: 'customers',
  viewerProtocolPolicy: 'redirect-to-https' as const,
  // It's these or none with PUT. `asked` refuses the others.
  allowedMethods: ALL_METHODS,
  cachedMethods: ['GET' as const, 'HEAD' as const],
  compress: false,
  cachePolicyId: NEVER_CACHE,
  // No policy for what goes on to S3, so that is nothing of the visitor's: no cookies, and not the query either.
  responseHeadersPolicyId,
  functionAssociations: [
    { eventType: 'viewer-request' as const, functionArn: asked.functionArn },
    { eventType: 'viewer-response' as const, functionArn: name.functionArn },
  ],
  trustedKeyGroups: [groupId],
});

const daysOf = (ms: number) => Math.ceil(ms / DAY_MS) + SPARE_DAYS;

const createCustomerBucket = ({ stage, settings }: Place, site: AWS.CloudFront.Distribution) => {
  const bucketName = customerBucketName(stage, placeOf(settings));
  const arn = `arn:aws:s3:::${bucketName}` as const;
  const cloudFront = {
    Effect: 'Allow' as const,
    Principal: { Service: 'cloudfront.amazonaws.com' },
    Condition: { ArnEquals: { 'aws:SourceArn': site.distributionArn } },
  };
  return AWS.S3.Bucket('Customers', {
    bucketName,
    forceDestroy: !STAGES[stage].isProtected,
    objectOwnership: 'BucketOwnerEnforced',
    publicAccessBlock: {
      blockPublicAcls: true,
      ignorePublicAcls: true,
      blockPublicPolicy: true,
      restrictPublicBuckets: true,
    },
    // Songs can be sent, and not read. Only the worker gets those, with a link of its own from S3.
    policy: [
      { ...cloudFront, Sid: 'SiteReads', Action: ['s3:GetObject'], Resource: [`${arn}/videos/*`] },
      { ...cloudFront, Sid: 'SiteSends', Action: ['s3:PutObject'], Resource: [`${arn}/uploads/*`] },
      // Without this, S3 answers 403 for a video that is gone.
      { ...cloudFront, Sid: 'SiteLists', Action: ['s3:ListBucket'], Resource: [arn] },
    ],
    // None may delete `database-name`, where the service notes whose files these are. Without it, another database
    // could take them for leftovers.
    lifecycleRules: [
      {
        ID: 'unfinished-uploads',
        Status: 'Enabled',
        Filter: { Prefix: '' },
        AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
      },
      ...[
        { prefix: 'uploads/', keptMs: KEEP_UPLOAD_MS },
        { prefix: 'videos/', keptMs: PAID.keepVideoMs },
      ].map(({ prefix, keptMs }) => ({
        ID: `forgotten-${prefix.slice(0, -1)}`,
        Status: 'Enabled',
        Filter: { Prefix: prefix },
        Expiration: { Days: daysOf(keptMs) },
      })),
    ],
    tags: tagsFor(stage, 'videos'),
  });
};

/** It rings when there is work. What a message said is in the database, so none has to be kept for long. */
const createQueue = (stage: Stage) =>
  AWS.SQS.Queue('Work', {
    queueName: queueName(stage),
    messageRetentionPeriod: '1 hour',
    sqsManagedSseEnabled: true,
    tags: tagsFor(stage, 'api'),
  });

/**
 * S3 has no free count of requests. A link can be used more than once, so the watcher counts these messages.
 */
const countUploads = ({ stage, settings }: Place, bucket: AWS.S3.Bucket) =>
  Effect.gen(function* () {
    const { account, region } = placeOf(settings);
    const name = uploadsQueueName(stage);
    const queue = yield* AWS.SQS.Queue('Uploads', {
      queueName: name,
      // The shortest that there is.
      messageRetentionPeriod: '1 minute',
      sqsManagedSseEnabled: true,
      policy: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 's3.amazonaws.com' },
            Action: ['sqs:SendMessage'],
            Resource: [`arn:aws:sqs:${region}:${account}:${name}`],
            Condition: {
              StringEquals: { 'aws:SourceAccount': account },
              ArnEquals: {
                'aws:SourceArn': `arn:aws:s3:::${customerBucketName(stage, { account, region })}`,
              },
            },
          },
        ],
      },
      tags: tagsFor(stage, 'api'),
    });
    yield* bucket.bind('CountUploads', {
      notificationConfiguration: {
        QueueConfigurations: [
          {
            QueueArn: queue.queueArn,
            Events: ['s3:ObjectCreated:*'],
            Filter: { Key: { FilterRules: [{ Name: 'prefix', Value: 'uploads/' }] } },
          },
        ],
      },
    });
  });

/** The back function gives this to the worker, for an hour each time, and nobody else can. */
const createListener = ({ stage, settings }: Place, back: AWS.Lambda.WebFunction) => {
  const { account, region } = placeOf(settings);
  return AWS.IAM.Role('Listener', {
    roleName: listenerName(stage),
    description: 'Listens for work on one queue',
    assumeRolePolicyDocument: {
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Principal: { AWS: back.roleArn }, Action: ['sts:AssumeRole'] },
      ],
    },
    inlinePolicies: {
      Listen: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Action: ['sqs:ReceiveMessage', 'sqs:DeleteMessage'],
            Resource: [`arn:aws:sqs:${region}:${account}:${queueName(stage)}`],
          },
        ],
      },
    },
    tags: tagsFor(stage, 'api'),
  });
};

const createWatcher = (
  { stage, settings }: Place,
  {
    topic,
    site,
    database,
    isOpen,
  }: {
    topic: AWS.SNS.Topic;
    site: AWS.CloudFront.Distribution;
    database: AWS.DSQL.Cluster;
    isOpen: boolean;
  },
) =>
  Effect.gen(function* () {
    const { account, region } = placeOf(settings);
    const names = functionNames(stage);
    const tokenName = secretName(stage, 'OPERATOR_TOKEN');
    const stateName = watcherStateName(stage);
    const watcher = yield* AWS.Lambda.Function('Watcher', {
      functionName: `${APP}-${stage}-watcher`,
      main: './infra/watcher/main.ts',
      // Alchemy leaves these out, and what Lambda has of them may be older than what is tested.
      build: { install: WATCHER_PACKAGES },
      // Otherwise it gets an address that anyone can call.
      functionUrl: false,
      architecture: 'arm64',
      memorySize: 256,
      timeout: Duration.seconds(90),
      // It runs again in five minutes anyway.
      eventInvokeConfig: { maximumRetryAttempts: 0 },
      logging: { retention: '30 days' },
      env: {
        STAGE: stage,
        PUBLIC_FUNCTION: names.public,
        BACK_FUNCTION: names.back,
        DATABASE_ID: database.clusterId,
        UPLOADS_QUEUE: uploadsQueueName(stage),
        STATE_PARAMETER: stateName,
        TOKEN_PARAMETER: tokenName,
        ALERTS_TOPIC: topic.topicArn,
        // In the first step of the first deploy, it may run before they are there.
        HAS_FUNCTIONS: String(isOpen),
        SITE_URL: Output.map(site.domainName, (address) => siteUrl(address, STAGES[stage].domain)),
      },
    });
    const parameter = (name: string) => `arn:aws:ssm:${region}:${account}:parameter${name}`;
    yield* watcher.bind('WatcherRights', {
      policyStatements: [
        // This one can't be narrowed down to a function.
        { Effect: 'Allow', Action: ['cloudwatch:GetMetricStatistics'], Resource: ['*'] },
        {
          Effect: 'Allow',
          Action: ['lambda:GetWebFunctionEndpoint', 'lambda:UpdateWebFunctionEndpoint'],
          Resource: Object.values(names).map(
            (name) => `arn:aws:lambda:${region}:${account}:web-function/${name}/endpoint/*`,
          ),
        },
        {
          Effect: 'Allow',
          Action: ['ssm:GetParameter'],
          Resource: [parameter(stateName), parameter(tokenName)],
        },
        { Effect: 'Allow', Action: ['ssm:PutParameter'], Resource: [parameter(stateName)] },
        { Effect: 'Allow', Action: ['sns:Publish'], Resource: [topic.topicArn] },
      ],
    });
    yield* AWS.Scheduler.every('5 minutes', {
      description: 'Looks at what the service costs',
    }).toLambda(watcher, { retryPolicy: { MaximumRetryAttempts: 0 } });
    return watcher;
  });

const is = (field: string, value: string) => `($.${field} = "${value}")`;
/** A render that goes wrong through no fault of the song. The worker's log ends up in the back's, so all are there. */
export const RENDER_TROUBLE = `{ ${[
  is('message', TROUBLES.crashed),
  is('message', TROUBLES.workerGone),
  is('message', TROUBLES.slowSong),
  `(${is('message', TROUBLES.gaveUp)} && (${[...OURS].map((code) => is('code', code)).join(' || ')}))`,
].join(' || ')} }`;

/** Ten alarms are free in an account. Each stage has five, and the mail has one. */
const createAlarms = (
  { stage }: Place,
  {
    topic,
    queue,
    watcher,
    back,
  }: {
    topic: AWS.SNS.Topic;
    queue: AWS.SQS.Queue;
    watcher: AWS.Lambda.Function;
    back: AWS.Lambda.WebFunction;
  },
) =>
  Effect.gen(function* () {
    const names = functionNames(stage);
    /** AWS writes the rest of the mail, and sends the same text when it is over. */
    const describe = (what: string, toDo: string, then = 'You have nothing to do.') =>
      `${siteName(stage)}: ${what} If this mail says ALARM: ${toDo} If it says OK, it is over. ${then}`;
    const stopCost = `If that doesn't help, set the rate limit of ${names.public} and ${names.back} to 0 in AWS Lambda. That stops the cost, and only the page and the sample songs go on.`;
    // The watcher leaves off what it didn't turn off itself.
    const turnOn = `If you set the rate limits to 0, set both back to ${RATE_LIMIT}, or the service stays off. Otherwise you have nothing to do.`;
    const common = {
      Period: FIVE_MINUTES,
      AlarmActions: [topic.topicArn],
      OKActions: [topic.topicArn],
      tags: tagsFor(stage, 'api'),
    };
    const ofWatcher = {
      ...common,
      Namespace: 'AWS/Lambda',
      Dimensions: [{ Name: 'FunctionName', Value: watcher.functionName }],
      Statistic: 'Sum' as const,
    };
    const ofQueue = {
      ...common,
      Namespace: 'AWS/SQS',
      Dimensions: [{ Name: 'QueueName', Value: queue.queueName }],
    };
    yield* AWS.CloudWatch.Alarm('WatcherFails', {
      ...ofWatcher,
      AlarmDescription: describe(
        'The check that turns the service off when it costs too much has failed at least twice in 15 minutes. The cost may have no limit.',
        `look at the log of ${APP}-${stage}-watcher. ${stopCost}`,
        turnOn,
      ),
      MetricName: 'Errors',
      EvaluationPeriods: 3,
      DatapointsToAlarm: 2,
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
    });
    yield* AWS.CloudWatch.Alarm('WatcherStopped', {
      ...ofWatcher,
      AlarmDescription: describe(
        "The check that turns the service off when it costs too much hasn't run for 15 minutes. The cost has no limit now.",
        `see if the schedule of ${APP}-${stage}-watcher is on. ${stopCost}`,
        turnOn,
      ),
      MetricName: 'Invocations',
      EvaluationPeriods: 3,
      Threshold: 1,
      ComparisonOperator: 'LessThanThreshold',
      TreatMissingData: 'breaching',
    });
    // A worker always has a request open, and each ends after 20 seconds without a message.
    yield* AWS.CloudWatch.Alarm('NoWorker', {
      ...ofQueue,
      AlarmDescription: describe(
        "The computer that makes the videos hasn't asked for work for 15 minutes. Ordered videos wait until it is back.",
        'see if it is on and connected, and start its worker again.',
      ),
      MetricName: 'NumberOfEmptyReceives',
      Statistic: 'Sum',
      EvaluationPeriods: 3,
      Threshold: 1,
      ComparisonOperator: 'LessThanThreshold',
      TreatMissingData: 'breaching',
    });
    yield* AWS.CloudWatch.Alarm('WorkWaits', {
      ...ofQueue,
      AlarmDescription: describe(
        'Work has waited for 15 minutes, and nothing has started on it.',
        'see if the computer that makes the videos is on, and start its worker again.',
      ),
      MetricName: 'ApproximateAgeOfOldestMessage',
      Statistic: 'Maximum',
      EvaluationPeriods: 1,
      Threshold: 15 * 60,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
    });
    const trouble = { metricName: 'RenderTrouble', metricNamespace: `${APP}/${stage}` };
    yield* AWS.Logs.MetricFilter('RenderTrouble', {
      logGroupName: Output.map(back.functionName, (name) => `/aws/lambda/web/${name}`),
      filterPattern: RENDER_TROUBLE,
      // Without the zeros, CloudWatch goes on with the last number it has, and the alarm stays on for hours.
      metricTransformations: [{ ...trouble, metricValue: '1', defaultValue: 0 }],
    });
    // One can be bad luck, and the second try mostly works.
    yield* AWS.CloudWatch.Alarm('RendersFail', {
      ...common,
      AlarmDescription: describe(
        'Making a video went wrong three times within an hour, probably not because of the songs.',
        `look for errors in the log of ${names.back}.`,
      ),
      Namespace: trouble.metricNamespace,
      MetricName: trouble.metricName,
      Statistic: 'Sum',
      Period: 60 * 60,
      EvaluationPeriods: 1,
      Threshold: 3,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
    });
  });

/** What the two functions need to know before there is a site in front of them. */
export const createSources = (stage: Stage) =>
  Effect.gen(function* () {
    const database = yield* AWS.DSQL.Cluster('Database', {
      deletionProtectionEnabled: STAGES[stage].isProtected,
      tags: tagsFor(stage, 'api'),
    });
    return { database, queue: yield* createQueue(stage) };
  });

export const createApi = (
  place: Place,
  {
    site,
    database,
    queue,
    back,
    isOpen,
  }: {
    site: AWS.CloudFront.Distribution;
    database: AWS.DSQL.Cluster;
    queue: AWS.SQS.Queue;
    back: AWS.Lambda.WebFunction;
    isOpen: boolean;
  },
) =>
  Effect.gen(function* () {
    const { stage, settings } = place;
    yield* countUploads(place, yield* createCustomerBucket(place, site));
    yield* createListener(place, back);
    const topic = yield* AWS.SNS.Topic('Alerts', {
      topicName: `${APP}-${stage}-alerts`,
      tags: tagsFor(stage, 'api'),
    });
    yield* AWS.SNS.Subscription('AlertsEmail', {
      topicArn: topic.topicArn,
      protocol: 'email',
      endpoint: settings.SITE_ALERT_EMAIL,
    });
    const watcher = yield* createWatcher(place, { topic, site, database, isOpen });
    yield* createAlarms(place, { topic, queue, watcher, back });
  });
