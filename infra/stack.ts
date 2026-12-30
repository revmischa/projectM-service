import { readFileSync } from 'node:fs';
import * as AWS from '@alchemy.run/aws';
import * as Alchemy from 'alchemy';
import * as RemovalPolicy from 'alchemy/RemovalPolicy';
import { inMemoryState } from 'alchemy/State/InMemoryState';
import { localState } from 'alchemy/State/LocalState';
import * as Effect from 'effect/Effect';
import {
  createApi,
  createCustomerOrigin,
  createLinkKeys,
  createSources,
  videosBehavior,
} from './api.ts';
import { nameFunction, requestFunction, responseFunction } from './edge.ts';
import { countOnly, firewallRules } from './firewall.ts';
import { createFunctions, functionBehaviors, functionOrigins } from './functions.ts';
import { createMail } from './mail.ts';
import { filesPolicy } from './policy.ts';
import { releaseSchema } from './release.ts';
import { serviceSchema } from './service.ts';
import { readSettings } from './settings.ts';
import {
  APP,
  fileOriginsOf,
  filesBucketName,
  type Part,
  STAGES,
  stageSchema,
  stateStoreName,
  tagsFor,
} from './stage.ts';

// Set by `infra/site.ts`, which starts Alchemy.
const stage = stageSchema.parse(process.env.ALCHEMY_STAGE);
const releaseFile = process.env.SITE_RELEASE;
const release = releaseFile
  ? releaseSchema.parse(JSON.parse(readFileSync(releaseFile, 'utf8')))
  : undefined;
const { domain, isProtected, ownsFiles, hasLocalState, hasApi } = STAGES[stage];
const settings = readSettings(process.env);
const service = process.env.SITE_SERVICE
  ? serviceSchema.parse(JSON.parse(process.env.SITE_SERVICE))
  : undefined;
const accounts = {
  prod: ownsFiles
    ? settings.SITE_AWS_ACCOUNT_ID
    : (settings.SITE_PROD_ACCOUNT_ID ?? settings.SITE_AWS_ACCOUNT_ID),
  dev: ownsFiles
    ? (settings.SITE_DEV_ACCOUNT_ID ?? settings.SITE_AWS_ACCOUNT_ID)
    : settings.SITE_AWS_ACCOUNT_ID,
};
const filesBucket = filesBucketName({ account: accounts.prod, region: settings.SITE_AWS_REGION });

/** Policies of AWS's own. The free plan of CloudFront allows no others. */
const CACHE_BY_ADDRESS = '658327ea-f89d-4fab-a63d-7e88639e58f6';
/** For errors, which don't go through our function for headers. */
const SECURITY_HEADERS_POLICY = '67f7725c-6f97-4210-82d7-5512b31e9d03';
const DAY = 1;
/** An email at each of these, in dollars a month. */
const BUDGET_STEPS = [10, 20, 30, 40, 50];

const tags = (part: Part) => tagsFor(stage, part);

/** The firewall. The free plan needs one, with at most 5 rules. */
const createFirewall = AWS.WAFv2.WebACL('Firewall', {
  scope: 'CLOUDFRONT',
  description: 'Trackmelt',
  rules: hasApi ? firewallRules : [],
  visibilityConfig: countOnly(`${APP}-${stage}`),
  tags: tags('page'),
});

const createCertificate = (name: string) =>
  AWS.ACM.Certificate('Certificate', {
    domainName: name,
    subjectAlternativeNames: [`www.${name}`],
    tags: tags('page'),
  });

/**
 * What everything with our tag costs in a month, both stages together. Counts nothing until the tag
 * is switched on in billing.
 */
const createBudget = () =>
  AWS.Budgets.Budget('Budget', {
    budgetName: `${APP}-${stage}`,
    budgetLimit: { amount: String(BUDGET_STEPS.at(-1)), unit: 'USD' },
    costFilters: { TagKeyValue: [`user:app$${APP}`] },
    // What is used, even while credits pay for it.
    costTypes: { includeCredit: false, includeRefund: false },
    notifications: BUDGET_STEPS.map((threshold) => ({
      notificationType: 'ACTUAL',
      comparisonOperator: 'GREATER_THAN',
      threshold,
      thresholdType: 'ABSOLUTE_VALUE',
      subscribers: [{ subscriptionType: 'EMAIL', address: settings.SITE_ALERT_EMAIL }],
    })),
    tags: tags('budget'),
  });

/** The page, presets, loops and samples of both stages. Nothing of customers. */
const createFilesBucket = AWS.S3.Bucket('Files', {
  bucketName: filesBucket,
  objectOwnership: 'BucketOwnerEnforced',
  policy: filesPolicy({ bucket: filesBucket, ...accounts }),
  tags: tags('media'),
  publicAccessBlock: {
    blockPublicAcls: true,
    ignorePublicAcls: true,
    blockPublicPolicy: true,
    restrictPublicBuckets: true,
  },
  lifecycleRules: [
    {
      ID: 'unfinished-uploads',
      Status: 'Enabled',
      Filter: { Prefix: '' },
      AbortIncompleteMultipartUpload: { DaysAfterInitiation: DAY },
    },
  ],
});

/** The two functions with what they need, and how CloudFront gets to them. */
const createService = Effect.fn(function* () {
  if (!service) throw new Error('SITE_SERVICE is not set');
  const { isOpen, downloadsKey, ...rest } = service;
  const { database, queue } = yield* createSources(stage);
  const linkKeys = yield* createLinkKeys(downloadsKey);
  const functions = yield* createFunctions({
    ...{ stage, settings, database, queue, downloadsKeyId: linkKeys.keyId, ...rest },
  });
  const name = yield* AWS.CloudFront.Function('VideoName', { code: nameFunction() });
  const customers = yield* createCustomerOrigin({ stage, settings });
  const videos = videosBehavior(linkKeys.groupId, SECURITY_HEADERS_POLICY, name);
  const { public: visitors, back } = functions;
  return {
    database,
    queue,
    back,
    isOpen,
    // Before its tables are there, the service can't start, so nobody is sent to it.
    origins: [customers, ...(isOpen ? functionOrigins(functions) : [])],
    behaviors: [...(isOpen ? functionBehaviors : []), videos],
    outputs: {
      database: database.endpoint,
      roles: { public: visitors.roleArn, back: back.roleArn },
      urls: { public: visitors.url, back: back.url },
    },
  };
});

const site = Effect.gen(function* () {
  if (ownsFiles) yield* createFilesBucket;
  // The first deploy starts with this alone, and sends the files before anything shows them.
  if (!release) return {};
  yield* createBudget();
  const access = yield* AWS.CloudFront.OriginAccessControl('FilesAccess', { originType: 's3' });
  const request = yield* AWS.CloudFront.Function('Request', { code: requestFunction(release) });
  const response = yield* AWS.CloudFront.Function('Response', {
    code: responseFunction(
      fileOriginsOf(stage, {
        account: settings.SITE_AWS_ACCOUNT_ID,
        region: settings.SITE_AWS_REGION,
      }),
    ),
  });
  const firewall = domain ? yield* createFirewall : undefined;
  const certificate = domain ? yield* createCertificate(domain) : undefined;
  const api = hasApi ? yield* createService() : undefined;

  const distribution = yield* AWS.CloudFront.Distribution('Site', {
    comment: `Trackmelt ${stage}`,
    tags: tags('page'),
    ...(domain ? { aliases: [domain, `www.${domain}`] } : {}),
    origins: [
      {
        id: 'files',
        domainName: `${filesBucket}.s3.${settings.SITE_AWS_REGION}.amazonaws.com`,
        s3Origin: true,
        originAccessControlId: access.originAccessControlId,
      },
      ...(api ? api.origins : []),
    ],
    // The free plan allows 5, with the default.
    ...(api ? { orderedCacheBehaviors: api.behaviors } : {}),
    defaultCacheBehavior: {
      targetOriginId: 'files',
      viewerProtocolPolicy: 'redirect-to-https',
      allowedMethods: ['GET', 'HEAD'],
      cachedMethods: ['GET', 'HEAD'],
      compress: true,
      cachePolicyId: CACHE_BY_ADDRESS,
      responseHeadersPolicyId: SECURITY_HEADERS_POLICY,
      functionAssociations: [
        { eventType: 'viewer-request', functionArn: request.functionArn },
        { eventType: 'viewer-response', functionArn: response.functionArn },
      ],
    },
    httpVersion: 'http2and3',
    ...(firewall ? { webAclId: firewall.webAclArn } : {}),
    viewerCertificate: certificate
      ? {
          acmCertificateArn: certificate.certificateArn,
          sslSupportMethod: 'sni-only',
          minimumProtocolVersion: 'TLSv1.2_2021',
        }
      : { cloudFrontDefaultCertificate: true },
  });
  for (const name of domain ? [domain, `www.${domain}`] : []) {
    for (const type of ['A', 'AAAA'] as const) {
      yield* AWS.Route53.Record(`${name === domain ? 'Site' : 'Www'}${type}`, {
        name,
        type,
        aliasTarget: {
          hostedZoneId: distribution.hostedZoneId,
          dnsName: distribution.domainName,
        },
      });
    }
  }
  if (domain) yield* createMail(stage, domain, settings);
  if (api) yield* createApi({ stage, settings }, { site: distribution, ...api });
  return {
    address: distribution.domainName,
    distributionId: distribution.distributionId,
    functions: [request.functionName, response.functionName],
    // For the plan, see docs/HOSTING.md.
    distribution: distribution.distributionArn,
    ...(firewall ? { firewall: firewall.webAclArn } : {}),
    ...(api ? { api: api.outputs } : {}),
  };
});

/** For `prod` in a bucket, encrypted. Before the first deploy, a preview has none. */
const state = process.env.SITE_WITHOUT_STATE
  ? inMemoryState()
  : hasLocalState
    ? localState()
    : AWS.state({ backend: 's3', name: stateStoreName(stage) });

export default Alchemy.Stack(
  'trackmelt',
  { providers: AWS.providers(), state },
  site.pipe(isProtected ? RemovalPolicy.protect() : RemovalPolicy.destroy()),
);
