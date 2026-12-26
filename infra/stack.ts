import { readFileSync } from 'node:fs';
import * as AWS from '@alchemy.run/aws';
import * as Alchemy from 'alchemy';
import * as RemovalPolicy from 'alchemy/RemovalPolicy';
import { inMemoryState } from 'alchemy/State/InMemoryState';
import { localState } from 'alchemy/State/LocalState';
import * as Effect from 'effect/Effect';
import { z } from 'zod';
import { createApi, createCustomerOrigin, createLinkKeys, videosBehavior } from './api.ts';
import { nameFunction, requestFunction, responseFunction } from './edge.ts';
import { firewallRules } from './firewall.ts';
import { filesPolicy } from './policy.ts';
import { releaseSchema } from './release.ts';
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
const downloadsKey = process.env.SITE_DOWNLOADS_KEY;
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
  const customers = hasApi ? yield* createCustomerOrigin({ stage, settings }) : undefined;
  const linkKeys = hasApi ? yield* createLinkKeys(z.string().parse(downloadsKey)) : undefined;
  const name = hasApi
    ? yield* AWS.CloudFront.Function('VideoName', { code: nameFunction() })
    : undefined;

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
      ...(customers ? [customers] : []),
    ],
    // The API gets its own behaviors: /v1/* and /mcp. The free plan allows 5.
    ...(linkKeys && name
      ? {
          orderedCacheBehaviors: [videosBehavior(linkKeys.groupId, SECURITY_HEADERS_POLICY, name)],
        }
      : {}),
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
  const api = hasApi ? yield* createApi({ stage, settings }, distribution) : undefined;
  return {
    address: distribution.domainName,
    distributionId: distribution.distributionId,
    functions: [request.functionName, response.functionName],
    // For the plan, see docs/HOSTING.md.
    distribution: distribution.distributionArn,
    ...(firewall ? { firewall: firewall.webAclArn } : {}),
    // What the service gets as its settings, see docs/HOSTING.md.
    ...(api ? { api: { ...api, downloadsKey: linkKeys?.keyId } } : {}),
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
