import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evalStack } from 'alchemy/EvalStack';
import * as Output from 'alchemy/Output';
import * as Effect from 'effect/Effect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { firewallRules } from '../../../infra/firewall.ts';
import { SECRETS, type Secret } from '../../../infra/secrets.ts';
import type { Service } from '../../../infra/service.ts';
import { functionNames, type Stage } from '../../../infra/stage.ts';
import { costOf, LIMITS } from '../../../infra/watcher/decide.ts';
import { type Quality, usualVideoBytes } from '../../../src/render/spec.ts';
import { smallSite } from './cloudfront.ts';

const ACCOUNT = '111122223333';
const DOWNLOADS_KEY = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
}).publicKey;

interface Declared {
  Type: string;
  // biome-ignore lint/suspicious/noExplicitAny: these are whatever each kind of resource takes
  Props: any;
}
interface Stack {
  resources: Record<string, Declared>;
  bindings: Record<string, { data: { policyStatements: Statement[] } }[]>;
}
interface Statement {
  Action: string[];
  Resource: string[];
}

const SERVICE = {
  downloadsKey: DOWNLOADS_KEY,
  commit: 'abc',
  address: 'x.example',
  deploy: '1',
  off: [],
};

let dir = '';
/** What a stage is made of, without asking AWS. */
async function stackOf(stage: Stage, service: Partial<Service> = {}): Promise<Stack> {
  vi.resetModules();
  const env = {
    ALCHEMY_STAGE: stage,
    SITE_WITHOUT_STATE: '1',
    SITE_RELEASE: join(dir, 'release.json'),
    SITE_AWS_ACCOUNT_ID: ACCOUNT,
    SITE_AWS_REGION: 'us-west-2',
    SITE_ALERT_EMAIL: 'alerts@example.com',
    SITE_CONTACT_EMAIL: 'owner@inbox.example',
    // As in a deploy: `prod` gets none.
    SITE_SERVICE:
      stage === 'dev' ? JSON.stringify({ ...SERVICE, isOpen: true, ...service }) : undefined,
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const { default: stack } = await import('../../../infra/stack.ts');
  const read = evalStack(stack as never, (it) => Effect.succeed(it as unknown), { stage });
  return (await Effect.runPromise(read as Effect.Effect<unknown>)) as Stack;
}

let dev: Stack;
/** As at first, while the database has no tables. */
let closed: Stack;
/** The same commit once more, while one function is off. */
let again: Stack;
let prod: Stack;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'stack-'));
  await writeFile(join(dir, 'release.json'), JSON.stringify(smallSite().release));
  dev = await stackOf('dev');
  closed = await stackOf('dev', { isOpen: false, off: ['public'] });
  again = await stackOf('dev', { deploy: '2', off: ['public'] });
  prod = await stackOf('prod');
  // Loading all of Alchemy takes seconds, and far more on a busy machine.
}, 120_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true });
});

const propsOf = ({ resources }: Stack, name: string) => {
  const found = resources[name];
  if (!found) throw new Error(`There is no ${name}`);
  return found.Props;
};

describe('prod', () => {
  it('only has the page and its mail until the API is switched on', () => {
    const site = ['Files', 'Budget', 'FilesAccess', 'Request', 'Response', 'Site'];
    const domain = ['Firewall', 'Certificate', 'SiteA', 'SiteAAAA', 'WwwA', 'WwwAAAA'];
    const mail = [
      ...['Mail', 'MailCalls', 'MailDomain', 'MailFails', 'MailForwarder', 'MailKey0', 'MailKey1'],
      ...['MailKey2', 'MailRule', 'MailRules', 'MailRulesInUse', 'MailServer'],
    ];
    expect(Object.keys(prod.resources).sort()).toEqual([...site, ...domain, ...mail].sort());
    const { origins, orderedCacheBehaviors } = propsOf(prod, 'Site');
    expect(origins.map(({ id }: { id: string }) => id)).toEqual(['files']);
    expect(orderedCacheBehaviors).toBeUndefined();
    expect(propsOf(prod, 'Files').cors).toBeUndefined();
    expect(propsOf(prod, 'Firewall').rules).toEqual([]);
    expect(propsOf(prod, 'Response').code).not.toContain('connect-src');
    // Songs go to the site's own address, so the page needs no other.
    expect(propsOf(dev, 'Response').code).not.toContain('connect-src');
  });
});

describe('mail to the contact address', () => {
  const rule = `arn:aws:ses:us-west-2:${ACCOUNT}:receipt-rule-set/trackmelt-prod:receipt-rule/contact`;

  it('is taken in for that address only', () => {
    expect(propsOf(prod, 'MailRule')).toMatchObject({
      ruleName: 'contact',
      recipients: ['contact@trackmelt.com'],
    });
    expect(propsOf(prod, 'MailServer')).toMatchObject({
      ...{ name: 'trackmelt.com', type: 'MX' },
      records: ['10 inbound-smtp.us-west-2.amazonaws.com'],
    });
  });

  it('is in a bucket of its own, which only that rule writes to, for a month', () => {
    const { bucketName, policy, publicAccessBlock, lifecycleRules } = propsOf(prod, 'Mail');
    expect(Object.values(publicAccessBlock)).toEqual([true, true, true, true]);
    expect(policy).toEqual([
      {
        ...{ Sid: 'MailArrives', Effect: 'Allow', Principal: { Service: 'ses.amazonaws.com' } },
        ...{ Action: ['s3:PutObject'], Resource: [`arn:aws:s3:::${bucketName}/*`] },
        Condition: { StringEquals: { 'aws:SourceAccount': ACCOUNT, 'aws:SourceArn': rule } },
      },
    ]);
    expect(lifecycleRules).toMatchObject([{ Filter: { Prefix: '' }, Expiration: { Days: 30 } }]);
  });

  it('is passed on by a function that can write to nobody else', () => {
    expect(propsOf(prod, 'MailForwarder').functionUrl).toBe(false);
    expect(propsOf(prod, 'MailCalls')).toMatchObject({
      ...{ principal: 'ses.amazonaws.com', sourceAccount: ACCOUNT, sourceArn: rule },
    });
    const rights = prod.bindings.MailForwarder?.flatMap(({ data }) => data.policyStatements);
    const identity = `arn:aws:ses:us-west-2:${ACCOUNT}:identity`;
    expect(rights).toEqual([
      {
        ...{ Effect: 'Allow', Action: ['s3:GetObject'] },
        Resource: [`arn:aws:s3:::${propsOf(prod, 'Mail').bucketName}/*`],
      },
      {
        ...{ Effect: 'Allow', Action: ['ses:SendEmail', 'ses:SendRawEmail'] },
        Resource: [`${identity}/trackmelt.com`, `${identity}/owner@inbox.example`],
        Condition: {
          StringEquals: { 'ses:FromAddress': 'contact@trackmelt.com' },
          'ForAllValues:StringEquals': { 'ses:Recipients': ['owner@inbox.example'] },
        },
      },
    ]);
  });

  it('shows in an alarm when it fails once, also without the API', () => {
    expect(propsOf(prod, 'MailFails')).toMatchObject({
      ...{ Namespace: 'AWS/Lambda', MetricName: 'Errors', Statistic: 'Sum', Threshold: 1 },
      ...{ EvaluationPeriods: 1, TreatMissingData: 'notBreaching' },
    });
  });

  it('takes along each package of AWS that the function uses', () => {
    const code = readFileSync('infra/mail/main.ts', 'utf8');
    const used = [...code.matchAll(/from '(@aws-sdk\/[\w-]+)'/g)].map(([, name]) => name);
    expect(propsOf(prod, 'MailForwarder').build.install.toSorted()).toEqual(used.sort());
  });
});

describe('dev', () => {
  it('has what the service needs, and leaves the files of the page to prod', () => {
    const types = Object.values(dev.resources).map(({ Type }) => Type);
    for (const type of ['DSQL.Cluster', 'SQS.Queue', 'CloudFront.KeyGroup', 'SNS.Subscription']) {
      expect(types).toContain(`AWS.${type}`);
    }
    // What the free part of an account has is ten, for two stages.
    expect(types.filter((type) => type === 'AWS.CloudWatch.Alarm').length).toBeLessThanOrEqual(5);
    expect(dev.resources.Files).toBeUndefined();
  });

  it('has the same firewall as prod will have, so that its rules can be tried', () => {
    expect(propsOf(dev, 'Firewall').rules).toEqual(firewallRules);
    expect(propsOf(dev, 'Site').webAclId).toBeDefined();
  });

  it('has tags on all that can have them, so that its cost can be seen', () => {
    const without = Object.entries(dev.resources).filter(([, { Props }]) => !Props.tags);
    expect(without.map(([, { Type }]) => Type.replace('AWS.', '')).sort()).toEqual([
      ...Array(4).fill('CloudFront.Function'),
      'CloudFront.KeyGroup',
      ...Array(4).fill('CloudFront.OriginAccessControl'),
      ...['CloudFront.PublicKey', 'IAM.Role', 'Lambda.Function'],
      ...['Lambda.WebFunctionPermission', 'Lambda.WebFunctionPermission'],
      ...['Logs.MetricFilter', 'SNS.Subscription', 'Scheduler.Schedule'],
    ]);
  });

  it('says everything that AWS asks for when a behavior is added later', () => {
    const { orderedCacheBehaviors } = propsOf(dev, 'Site');
    expect(orderedCacheBehaviors.length).toBeGreaterThan(0);
    for (const behavior of orderedCacheBehaviors) {
      expect(behavior).toMatchObject({
        allowedMethods: expect.any(Array),
        cachedMethods: expect.any(Array),
        compress: expect.any(Boolean),
        smoothStreaming: false,
        fieldLevelEncryptionId: '',
        grpcConfig: { enabled: false },
        trustedKeyGroups: expect.any(Array),
        trustedSigners: [],
        functionAssociations: expect.any(Array),
        lambdaFunctionAssociations: [],
      });
    }
  });

  it('shows videos of its own bucket, and only with a signed link', () => {
    const { orderedCacheBehaviors, origins } = propsOf(dev, 'Site');
    const videos = orderedCacheBehaviors.at(-1);
    expect(videos).toMatchObject({ pathPattern: '/videos/*', targetOriginId: 'customers' });
    expect(videos.trustedKeyGroups).toHaveLength(1);
    // S3 gets nothing of the visitor's, and the function puts the name of the file into the answer.
    expect(videos.originRequestPolicyId).toBeUndefined();
    expect(
      videos.functionAssociations.map(({ eventType }: { eventType: string }) => eventType),
    ).toEqual(['viewer-request', 'viewer-response']);
    expect(propsOf(dev, 'CustomerRequest').code).toContain('Method Not Allowed');
    expect(propsOf(dev, 'VideoName').code).toContain('content-disposition');
    const { bucketName, policy, cors, publicAccessBlock } = propsOf(dev, 'Customers');
    expect(Object.values(publicAccessBlock)).toEqual([true, true, true, true]);
    expect(origins[1].domainName).toBe(`${bucketName}.s3.us-west-2.amazonaws.com`);
    expect(bucketName).not.toBe(propsOf(prod, 'Files').bucketName);
    // Songs of customers can be sent there, and not read.
    const rights = policy.map(({ Action, Resource }: Statement) => [Action, Resource].flat());
    expect(rights).toEqual([
      ['s3:GetObject', `arn:aws:s3:::${bucketName}/videos/*`],
      ['s3:PutObject', `arn:aws:s3:::${bucketName}/uploads/*`],
      ['s3:ListBucket', `arn:aws:s3:::${bucketName}`],
    ]);
    // No page sends anything to S3 itself.
    expect(cors).toBeUndefined();
  });

  it('counts each song that arrives, and lets only this bucket do so', () => {
    const { bucketName } = propsOf(dev, 'Customers');
    const [bound] = dev.bindings.Customers as unknown as {
      data: { notificationConfiguration: { QueueConfigurations: unknown[] } };
    }[];
    expect(bound?.data.notificationConfiguration.QueueConfigurations).toMatchObject([
      {
        Events: ['s3:ObjectCreated:*'],
        Filter: { Key: { FilterRules: [{ Name: 'prefix', Value: 'uploads/' }] } },
      },
    ]);
    const { queueName, policy } = propsOf(dev, 'Uploads');
    expect(propsOf(dev, 'Watcher').env.UPLOADS_QUEUE).toBe(queueName);
    expect(policy.Statement).toMatchObject([
      {
        ...{ Principal: { Service: 's3.amazonaws.com' }, Action: ['sqs:SendMessage'] },
        Condition: { ArnEquals: { 'aws:SourceArn': `arn:aws:s3:::${bucketName}` } },
      },
    ]);
  });

  it('keeps files longer than the service does, and deletes what it forgot', () => {
    const rules = propsOf(dev, 'Customers').lifecycleRules;
    const days = rules.map(({ Expiration }: { Expiration?: { Days: number } }) => Expiration?.Days);
    expect(days).toEqual([undefined, 10, 37]);
  });

  it('never deletes the note about whose files these are', () => {
    const { lifecycleRules } = propsOf(dev, 'Customers');
    type Rule = { Filter: { Prefix: string }; [action: string]: unknown };
    const reaching = lifecycleRules.filter(({ Filter }: Rule) =>
      'database-name'.startsWith(Filter.Prefix),
    );
    // This one only ends uploads that were never finished.
    expect(reaching.map((rule: Rule) => Object.keys(rule).sort())).toEqual([
      ['AbortIncompleteMultipartUpload', 'Filter', 'ID', 'Status'],
    ]);
  });

  it("doesn't let CloudFront read that note, or a song", () => {
    const { bucketName, policy } = propsOf(dev, 'Customers');
    const readable = policy
      .filter(({ Action }: Statement) =>
        Action.some((it) => !/^s3:(ListBucket|PutObject)$/.test(it)),
      )
      .flatMap(({ Resource }: Statement) => Resource);
    expect(readable).toEqual([`arn:aws:s3:::${bucketName}/videos/*`]);
    // Whoever could write the note could make another database delete everything.
    const writable = policy
      .filter(({ Action }: Statement) => Action.includes('s3:PutObject'))
      .flatMap(({ Resource }: Statement) => Resource);
    expect(writable).toEqual([`arn:aws:s3:::${bucketName}/uploads/*`]);
  });

  it('lets the worker listen on one queue, and do nothing else', () => {
    const { inlinePolicies } = propsOf(dev, 'Listener');
    expect(Object.values(inlinePolicies)).toEqual([
      expect.objectContaining({
        Statement: [
          {
            Effect: 'Allow',
            Action: ['sqs:ReceiveMessage', 'sqs:DeleteMessage'],
            Resource: [`arn:aws:sqs:us-west-2:${ACCOUNT}:${propsOf(dev, 'Work').queueName}`],
          },
        ],
      }),
    ]);
  });
});

describe('the two functions', () => {
  const rightsOf = (id: string) =>
    (dev.bindings[id] ?? []).flatMap(({ data }) => data.policyStatements);
  /** Each right with what it is for, without the ones on things that only AWS can name. */
  const listOf = (id: string) =>
    rightsOf(id)
      .flatMap(({ Action, Resource }) =>
        Action.flatMap((action) =>
          Resource.map((on) =>
            typeof on === 'string' ? `${action} ${on.split(':').at(-1)}` : action,
          ),
        ),
      )
      .sort();
  const bucket = `trackmelt-customers-dev-${ACCOUNT}-us-west-2`;
  const secrets = 'parameter/trackmelt/dev/secrets';

  it('of visitors can do no more than it has to', () => {
    expect(listOf('Public')).toEqual([
      'dsql:DbConnect',
      `s3:DeleteObject ${bucket}/uploads/*`,
      `s3:DeleteObject ${bucket}/videos/*`,
      `s3:GetObject ${bucket}/uploads/*`,
      `s3:GetObject ${bucket}/videos/*`,
      `s3:ListBucket ${bucket}`,
      'sqs:SendMessage trackmelt-dev-work',
      `ssm:GetParameter ${secrets}/DOWNLOADS_PRIVATE_KEY`,
      `ssm:GetParameter ${secrets}/LINK_SECRET`,
    ]);
  });

  it('of videos and payments can also save those, and let the worker listen', () => {
    expect(listOf('Back')).toEqual([
      'dsql:DbConnect',
      `s3:DeleteObject ${bucket}/uploads/*`,
      `s3:DeleteObject ${bucket}/videos/*`,
      `s3:GetObject ${bucket}/database-name`,
      `s3:GetObject ${bucket}/uploads/*`,
      `s3:GetObject ${bucket}/videos/*`,
      `s3:ListBucket ${bucket}`,
      `s3:PutObject ${bucket}/database-name`,
      `s3:PutObject ${bucket}/uploads/*`,
      `s3:PutObject ${bucket}/videos/*`,
      'sqs:SendMessage trackmelt-dev-work',
      `ssm:GetParameter ${secrets}/DOWNLOADS_PRIVATE_KEY`,
      `ssm:GetParameter ${secrets}/LINK_SECRET`,
      `ssm:GetParameter ${secrets}/OPERATOR_TOKEN`,
      `ssm:GetParameter ${secrets}/WORKER_TOKEN`,
      'sts:AssumeRole role/trackmelt-dev-listener',
    ]);
  });

  it('never sign in to the database as someone who can change its tables', () => {
    const everything = JSON.stringify([dev.resources, dev.bindings]);
    expect(everything).toContain('dsql:DbConnect');
    expect(everything).not.toContain('DbConnectAdmin');
    expect(everything).not.toMatch(/postgres:\/\/(?!visitors@|back@)/);
    expect(everything).not.toMatch(/"(dsql|s3|sqs|ssm|sts|lambda|kms):\*"/);
  });

  it('only let CloudFront in, and cost no more than two environments', () => {
    for (const [id, role] of [
      ['Public', 'public'],
      ['Back', 'back'],
    ] as const) {
      expect(propsOf(dev, id)).toMatchObject({
        functionName: functionNames('dev')[role],
        ...{ authType: 'IamAuth', maxEnvironments: 2, rateLimit: 100 },
      });
      expect(propsOf(dev, id).env).toMatchObject({
        MAX_QUALITY: '1080p',
        ROLE: role,
        SECRETS_PATH: `/${secrets.slice(10)}`,
      });
    }
    const grants = Object.values(dev.resources).filter(({ Type }) => Type.endsWith('Permission'));
    expect(grants.map(({ Props }) => Props.principal)).toEqual(
      Array(2).fill('cloudfront.amazonaws.com'),
    );
  });

  it('take the visitor that CloudFront has seen for the caller, and not what the visitor sends', () => {
    for (const id of ['Public', 'Back']) expect(propsOf(dev, id).env.PROXIES).toBe('2');
  });

  it('have no secret in their settings', () => {
    for (const id of ['Public', 'Back']) {
      const names = Object.keys(propsOf(dev, id).env);
      expect(names.filter((name) => SECRETS.includes(name as Secret))).toEqual([]);
    }
  });

  it('stay turned off if they were', () => {
    expect(propsOf(closed, 'Public').rateLimit).toBe(0);
    expect(propsOf(closed, 'Back').rateLimit).toBe(100);
  });

  it('are new with each deploy, also with the same commit, and one that is off stays off', () => {
    for (const id of ['Public', 'Back']) {
      const [first, second] = [propsOf(dev, id).env, propsOf(again, id).env];
      expect(second.COMMIT).toBe(first.COMMIT);
      expect(second.DEPLOY).not.toBe(first.DEPLOY);
    }
    expect([propsOf(again, 'Public').rateLimit, propsOf(again, 'Back').rateLimit]).toEqual([
      0, 100,
    ]);
  });

  it('come one after the other', () => {
    // An output of the back, which Alchemy has to wait for.
    expect(typeof propsOf(dev, 'Back').description).toBe('undefined');
    expect(Output.isOutput(propsOf(dev, 'Public').description)).toBe(true);
  });

  it('are the only ones who the worker gets its login from', () => {
    const [trust] = propsOf(dev, 'Listener').assumeRolePolicyDocument.Statement;
    expect(Output.isOutput(trust.Principal.AWS)).toBe(true);
    expect(trust.Condition).toBeUndefined();
  });
});

describe('the rules of CloudFront', () => {
  type Rule = Record<string, unknown>;
  const rulesOf = (stack: Stack): Rule[] => propsOf(stack, 'Site').orderedCacheBehaviors;

  it('are five with the default, which is all that the plan has', () => {
    expect(rulesOf(dev).map((rule) => [rule.pathPattern, rule.targetOriginId])).toEqual([
      ['/v1/back/*', 'back'],
      ['/v1/*', 'public'],
      ['/mcp', 'public'],
      ['/videos/*', 'customers'],
    ]);
  });

  it('keep nothing of what the functions answer, and pass everything on but the host', () => {
    for (const rule of rulesOf(dev).slice(0, 3)) {
      expect(rule).toMatchObject({
        cachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
        originRequestPolicyId: 'b689b0a8-53d0-40ab-baf2-68738e2966ac',
      });
      expect(rule.allowedMethods).toContain('POST');
    }
  });

  it('send nobody to the functions before the database is ready', () => {
    expect(rulesOf(closed).map(({ pathPattern }) => pathPattern)).toEqual(['/videos/*']);
    const { origins } = propsOf(closed, 'Site');
    expect(origins.map(({ id }: { id: string }) => id)).toEqual(['files', 'customers']);
    expect(Object.keys(closed.resources)).toEqual(expect.arrayContaining(['Public', 'Back']));
  });
});

it('keeps no request of a visitor in the firewall, with or without the API', () => {
  const settings = [propsOf(prod, 'Firewall'), ...firewallRules].map(
    (it) => it.visibilityConfig ?? it.VisibilityConfig,
  );
  expect(settings).toHaveLength(firewallRules.length + 1);
  for (const it of settings) expect(it).toMatchObject({ SampledRequestsEnabled: false });
});

it('has limits for a day and a month that fit each other', () => {
  const { env } = propsOf(dev, 'Public');
  const perDay = Number(env.MAX_RENDERS_PER_DAY);
  // Or the site would close for the rest of a month after some busy days.
  expect(Number(env.MAX_RENDERS_PER_MONTH)).toBeGreaterThanOrEqual(perDay * 30);
  // Videos get 90% of what is sent. That is enough to watch each of a full day once if all are free ones. In the best
  // quality it is only enough for half of them, and the others have to wait for the next day.
  const sent = Number(env.MAX_DOWNLOAD_GB_PER_DAY) * 1e9 * 0.9;
  const bytesOf = (quality: Quality) => perDay * usualVideoBytes({ quality, fps: 30 });
  expect(sent).toBeGreaterThan(bytesOf('720p'));
  expect(sent).toBeGreaterThan(bytesOf(env.MAX_QUALITY) / 2);
});

describe('the firewall', () => {
  type Matcher = (typeof firewallRules)[number]['Statement'];
  const matches = (it: Matcher | undefined, address: string): boolean => {
    if (it?.AndStatement)
      return it.AndStatement.Statements?.every((each) => matches(each, address)) ?? false;
    if (it?.OrStatement)
      return it.OrStatement.Statements?.some((each) => matches(each, address)) ?? false;
    if (it?.NotStatement) return !matches(it.NotStatement.Statement, address);
    const { SearchString, TextTransformations, PositionalConstraint } =
      it?.ByteMatchStatement ?? {};
    const text = Buffer.from(SearchString as Uint8Array).toString();
    const isDecoded = TextTransformations?.[0]?.Type === 'URL_DECODE';
    const path = isDecoded ? decodeURIComponent(address) : address;
    return PositionalConstraint === 'CONTAINS' ? path.includes(text) : path.startsWith(text);
  };
  /** How many requests to this path one address gets in five minutes, or everybody together. */
  const limitOf = (address: string, by: 'IP' | 'CUSTOM_KEYS' = 'IP') => {
    const limits = firewallRules.flatMap(({ Statement }) => {
      const { ScopeDownStatement, Limit, EvaluationWindowSec, AggregateKeyType } =
        Statement?.RateBasedStatement ?? {};
      if (AggregateKeyType !== by) return [];
      if (!Limit || !EvaluationWindowSec || !matches(ScopeDownStatement, address)) return [];
      return [(Limit * 300) / EvaluationWindowSec];
    });
    return Math.min(...limits);
  };
  const DAY = 24 * 12;

  it('limits everything that costs something', () => {
    const paths = [
      '/v1/offer',
      '/mcp',
      '/v1/back/health',
      '/v1/back/worker/claim',
      '/videos/a.mp4',
    ];
    for (const path of paths) expect(limitOf(path), path).toBeLessThan(Number.POSITIVE_INFINITY);
    // However it is written. CloudFront tidies up a path to choose who gets it, and sends it on as it came.
    for (const path of [
      ...['/v1/%62ack/health', '/%76ideos/a.mp4', '/%761/offer'],
      ...['/x/../v1/offer', '/./v1/offer', '/x/../v1/back/health', '/x/../mcp', '/./videos/a.mp4'],
      ...['//v1/offer', '//v1/back/health', '//videos/a.mp4', '/x/%2e%2e/v1/offer'],
      ...['/v1/back/../offer', '/v1/x/../back/health', '/v1//back/health'],
    ]) {
      expect(limitOf(path), path).toBeLessThan(Number.POSITIVE_INFINITY);
    }
    expect(limitOf('/')).toBe(Number.POSITIVE_INFINITY);
    // The plan allows five.
    expect(firewallRules.length).toBeLessThanOrEqual(5);
  });

  it('limits how often each link to send a song is used, from everywhere together', () => {
    const rule = firewallRules.find(({ Name }) => Name === 'uses-per-upload');
    expect(rule?.Statement?.RateBasedStatement?.CustomKeys).toMatchObject([
      { UriPath: { TextTransformations: [{ Type: 'URL_DECODE' }, { Type: 'NORMALIZE_PATH' }] } },
    ]);
    for (const path of ['/videos/upload/upl_a', '/videos/%75pload/upl_a']) {
      expect(limitOf(path, 'CUSTOM_KEYS')).toBe(10);
    }
    expect(limitOf('/videos/a.mp4', 'CUSTOM_KEYS')).toBe(Number.POSITIVE_INFINITY);
  });

  it('leaves room for people, and for the worker, which sends about 30 a minute', () => {
    // Five videos in the making take 260 a minute.
    expect(limitOf('/v1/renders/ren_1') / 5).toBeGreaterThan(260);
    expect(limitOf('/v1/back/worker/renders/ren_1/renew') / 5).toBeGreaterThan(30 * 5);
    expect(limitOf('/videos/a.mp4') / 5).toBeGreaterThan(500);
  });

  it('keeps one address far from what turns a function off, all day long', () => {
    // Refusing or answering something small takes under a millisecond here, so this is a slow machine.
    const costOfDay = (path: string) => {
      const requests = limitOf(path) * DAY;
      return costOf({ cpuMs: requests * 2, activeMs: 0, peakMb: 300, requests });
    };
    expect(costOfDay('/v1/offer')).toBeLessThan(LIMITS.public / 4);
    expect(costOfDay('/v1/back/health')).toBeLessThan(LIMITS.back / 10);
  });
});

describe('the watcher', () => {
  it('has no address, and may only change the limits of the two functions', () => {
    expect(propsOf(dev, 'Watcher').functionUrl).toBe(false);
    const statements = (dev.bindings.Watcher ?? []).flatMap(({ data }) => data.policyStatements);
    const changes = statements.filter(({ Action }) => Action.some((it) => /:(Put|Upd)/.test(it)));
    expect(changes.flatMap(({ Action, Resource }) => [...Action, ...Resource])).toEqual([
      ...['lambda:GetWebFunctionEndpoint', 'lambda:UpdateWebFunctionEndpoint'],
      `arn:aws:lambda:us-west-2:${ACCOUNT}:web-function/trackmelt-dev-public/endpoint/*`,
      `arn:aws:lambda:us-west-2:${ACCOUNT}:web-function/trackmelt-dev-back/endpoint/*`,
      'ssm:PutParameter',
      `arn:aws:ssm:us-west-2:${ACCOUNT}:parameter/trackmelt/dev/watcher`,
    ]);
    const everything = statements.filter(({ Resource }) => Resource.includes('*'));
    expect(everything.flatMap(({ Action }) => Action)).toEqual(['cloudwatch:GetMetricStatistics']);
  });

  it('takes along each package of AWS that it uses, since they are left out otherwise', () => {
    const code = readFileSync('infra/watcher/main.ts', 'utf8');
    const used = [...code.matchAll(/from '(@aws-sdk\/[\w-]+)'/g)].map(([, name]) => name);
    expect(propsOf(dev, 'Watcher').build.install.toSorted()).toEqual(used.sort());
  });

  it('expects both functions once visitors get to them', () => {
    expect(propsOf(dev, 'Watcher').env.HAS_FUNCTIONS).toBe('true');
    expect(propsOf(closed, 'Watcher').env.HAS_FUNCTIONS).toBe('false');
    const { PUBLIC_FUNCTION, BACK_FUNCTION } = propsOf(dev, 'Watcher').env;
    expect(propsOf(dev, 'Public').functionName).toBe(PUBLIC_FUNCTION);
    expect(propsOf(dev, 'Back').functionName).toBe(BACK_FUNCTION);
  });

  it('only knows the name of the token, which it asks for when it needs it', () => {
    const { env } = propsOf(dev, 'Watcher');
    expect(env.TOKEN_PARAMETER).toBe('/trackmelt/dev/secrets/OPERATOR_TOKEN');
    expect(Object.keys(env).sort()).toEqual([
      ...[
        'ALERTS_TOPIC',
        'BACK_FUNCTION',
        'DATABASE_ID',
        'HAS_FUNCTIONS',
        'PUBLIC_FUNCTION',
        'SITE_URL',
      ],
      ...['STAGE', 'STATE_PARAMETER', 'TOKEN_PARAMETER', 'UPLOADS_QUEUE'],
    ]);
  });
});

it('sends an email for each alarm, and when it is over', () => {
  const alarms = Object.values(dev.resources).filter(({ Type }) => Type.endsWith('.Alarm'));
  expect(alarms).toHaveLength(5);
  for (const { Props } of alarms) {
    expect([Props.AlarmActions.length, Props.OKActions.length]).toEqual([1, 1]);
    expect(Props.AlarmDescription).toMatch(/^Trackmelt test site: .* If this mail says ALARM: /);
    // AWS takes no more.
    expect(Props.AlarmDescription.length).toBeLessThanOrEqual(1024);
  }
  // Someone may have turned off everything by hand, and only they can turn it on again.
  for (const id of ['WatcherFails', 'WatcherStopped']) {
    expect(propsOf(dev, id).AlarmDescription).toMatch(
      /If it says OK, it is over\. If you set the rate limits to 0, set both back to 100/,
    );
  }
  // Without data there is nobody who listens, or nothing that watches.
  const silent = alarms.filter(({ Props }) => Props.TreatMissingData === 'breaching');
  expect(silent.map(({ Props }) => Props.MetricName).sort()).toEqual([
    'Invocations',
    'NumberOfEmptyReceives',
  ]);
});

it('counts the renders that go wrong through no fault of the song, in the log of the back', () => {
  const { logGroupName, filterPattern, metricTransformations } = propsOf(dev, 'RenderTrouble');
  // The name comes from the function, so that the filter waits for its log.
  expect(Output.isOutput(logGroupName)).toBe(true);
  expect(filterPattern).toBe(
    '{ ($.message = "the renderer crashed, trying again") || ($.message = "worker gone during a render") || ' +
      '($.message = "a song took too long to decode") || ' +
      '(($.message = "render gave up") && (($.code = "internal") || ($.code = "render_failed") || ($.code = "timeout"))) }',
  );
  const [{ metricName, metricNamespace, defaultValue }] = metricTransformations;
  // Or the alarm would not end.
  expect(defaultValue).toBe(0);
  expect(propsOf(dev, 'RendersFail')).toMatchObject({
    ...{ Namespace: metricNamespace, MetricName: metricName, Statistic: 'Sum' },
    ...{ Period: 3600, Threshold: 3 },
  });
});
