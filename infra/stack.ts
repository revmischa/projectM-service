import { readFileSync } from 'node:fs';
import * as AWS from '@alchemy.run/aws';
import * as Alchemy from 'alchemy';
import * as Output from 'alchemy/Output';
import * as RemovalPolicy from 'alchemy/RemovalPolicy';
import { inMemoryState } from 'alchemy/State/InMemoryState';
import * as Effect from 'effect/Effect';
import { requestFunction, responseFunction } from './edge.ts';
import { releaseSchema } from './release.ts';
import { readSettings } from './settings.ts';
import { APP, type Part, STAGES, stageSchema, stateStoreName, tagsFor } from './stage.ts';

// Set by `infra/site.ts`, which starts Alchemy.
const stage = stageSchema.parse(process.env.ALCHEMY_STAGE);
const releaseFile = process.env.SITE_RELEASE;
const release = releaseFile
  ? releaseSchema.parse(JSON.parse(readFileSync(releaseFile, 'utf8')))
  : undefined;
const { domain, isProtected } = STAGES[stage];

/** Policies of AWS's own. The free plan of CloudFront allows no others. */
const CACHE_BY_ADDRESS = '658327ea-f89d-4fab-a63d-7e88639e58f6';
/** For errors, which don't go through our function for headers. */
const SECURITY_HEADERS_POLICY = '67f7725c-6f97-4210-82d7-5512b31e9d03';
const DAY = 1;
/** An email at each of these, in dollars a month. */
const BUDGET_STEPS = [10, 20, 30, 40, 50];

const tags = (part: Part) => tagsFor(stage, part);

/** The firewall. The free plan needs one, with at most 5 rules. The limit per address goes in here. */
const createFirewall = AWS.WAFv2.WebACL('Firewall', {
  scope: 'CLOUDFRONT',
  description: 'Trackmelt',
  rules: [],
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
      subscribers: [
        { subscriptionType: 'EMAIL', address: readSettings(process.env).SITE_ALERT_EMAIL },
      ],
    })),
    tags: tags('budget'),
  });

const site = Effect.gen(function* () {
  const bucket = yield* AWS.S3.Bucket('Files', {
    objectOwnership: 'BucketOwnerEnforced',
    // `alchemy destroy` takes the files along, but only where it may run at all.
    forceDestroy: !isProtected,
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
  // The first deploy starts with this alone, and sends the files before anything shows them.
  if (!release) return { bucket: bucket.bucketName };
  yield* createBudget();
  const access = yield* AWS.CloudFront.OriginAccessControl('FilesAccess', { originType: 's3' });
  const request = yield* AWS.CloudFront.Function('Request', { code: requestFunction(release) });
  const response = yield* AWS.CloudFront.Function('Response', { code: responseFunction() });
  const firewall = domain ? yield* createFirewall : undefined;
  const certificate = domain ? yield* createCertificate(domain) : undefined;

  const distribution = yield* AWS.CloudFront.Distribution('Site', {
    comment: `Trackmelt ${stage}`,
    tags: tags('page'),
    ...(domain ? { aliases: [domain, `www.${domain}`] } : {}),
    origins: [
      {
        id: 'files',
        domainName: bucket.bucketRegionalDomainName,
        s3Origin: true,
        originAccessControlId: access.originAccessControlId,
      },
    ],
    // The API gets its own behaviors: /v1/* and /mcp. The free plan allows 5.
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
  const onlyTheSite = {
    Effect: 'Allow' as const,
    Principal: { Service: 'cloudfront.amazonaws.com' },
    Condition: { StringEquals: { 'AWS:SourceArn': distribution.distributionArn } },
  };
  yield* bucket.bind`OnlyTheSite`({
    policyStatements: [
      {
        ...onlyTheSite,
        Action: ['s3:GetObject'],
        Resource: [Output.interpolate`${bucket.bucketArn}/*`],
      },
      // Without this, S3 answers 403 for what isn't there. No address leads to the list itself.
      { ...onlyTheSite, Action: ['s3:ListBucket'], Resource: [bucket.bucketArn] },
    ],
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
  return {
    bucket: bucket.bucketName,
    address: distribution.domainName,
    distributionId: distribution.distributionId,
    functions: [request.functionName, response.functionName],
    // For the plan, see docs/HOSTING.md.
    distribution: distribution.distributionArn,
    ...(firewall ? { firewall: firewall.webAclArn } : {}),
  };
});

/** In a bucket of its own, whose secrets are encrypted. Before the first deploy, a preview has none. */
const state = process.env.SITE_WITHOUT_STATE
  ? inMemoryState()
  : AWS.state({ backend: 's3', name: stateStoreName(stage) });

export default Alchemy.Stack(
  'trackmelt',
  { providers: AWS.providers(), state },
  site.pipe(isProtected ? RemovalPolicy.protect() : RemovalPolicy.destroy()),
);
