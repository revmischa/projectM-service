import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evalStack } from 'alchemy/EvalStack';
import * as Effect from 'effect/Effect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { firewallRules } from '../../../infra/firewall.ts';
import type { Stage } from '../../../infra/stage.ts';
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

let dir = '';
/** What a stage is made of, without asking AWS. */
async function stackOf(stage: Stage): Promise<Stack> {
  vi.resetModules();
  const env = {
    ALCHEMY_STAGE: stage,
    SITE_WITHOUT_STATE: '1',
    SITE_RELEASE: join(dir, 'release.json'),
    SITE_AWS_ACCOUNT_ID: ACCOUNT,
    SITE_AWS_REGION: 'us-west-2',
    SITE_ALERT_EMAIL: 'alerts@example.com',
    // As in a deploy: `prod` gets none.
    SITE_DOWNLOADS_KEY: stage === 'dev' ? DOWNLOADS_KEY : undefined,
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const { default: stack } = await import('../../../infra/stack.ts');
  const read = evalStack(stack as never, (it) => Effect.succeed(it as unknown), { stage });
  return (await Effect.runPromise(read as Effect.Effect<unknown>)) as Stack;
}

let dev: Stack;
let prod: Stack;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'stack-'));
  await writeFile(join(dir, 'release.json'), JSON.stringify(smallSite().release));
  dev = await stackOf('dev');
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
  it('only has the page until the API is switched on', () => {
    const site = ['Files', 'Budget', 'FilesAccess', 'Request', 'Response', 'Site'];
    const domain = ['Firewall', 'Certificate', 'SiteA', 'SiteAAAA', 'WwwA', 'WwwAAAA'];
    expect(Object.keys(prod.resources).sort()).toEqual([...site, ...domain].sort());
    const { origins, orderedCacheBehaviors } = propsOf(prod, 'Site');
    expect(origins.map(({ id }: { id: string }) => id)).toEqual(['files']);
    expect(orderedCacheBehaviors).toBeUndefined();
    expect(propsOf(prod, 'Files').cors).toBeUndefined();
    expect(propsOf(prod, 'Firewall').rules).toEqual([]);
    expect(propsOf(prod, 'Response').code).not.toContain('connect-src');
    expect(propsOf(dev, 'Response').code).toContain(propsOf(dev, 'Customers').bucketName);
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

  it('has tags on all that can have them, so that its cost can be seen', () => {
    const without = Object.entries(dev.resources).filter(([, { Props }]) => !Props.tags);
    expect(without.map(([, { Type }]) => Type.replace('AWS.', '')).sort()).toEqual([
      ...['CloudFront.Function', 'CloudFront.Function', 'CloudFront.Function'],
      'CloudFront.KeyGroup',
      ...['CloudFront.OriginAccessControl', 'CloudFront.OriginAccessControl'],
      ...['CloudFront.PublicKey', 'IAM.Role'],
      ...['Lambda.Function', 'SNS.Subscription', 'Scheduler.Schedule'],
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
    expect(orderedCacheBehaviors).toHaveLength(1);
    const [videos] = orderedCacheBehaviors;
    expect(videos).toMatchObject({ pathPattern: '/videos/*', targetOriginId: 'customers' });
    expect(videos.trustedKeyGroups).toHaveLength(1);
    // S3 gets nothing of the visitor's, and the function puts the name of the file into the answer.
    expect(videos.originRequestPolicyId).toBeUndefined();
    expect(videos.functionAssociations).toMatchObject([{ eventType: 'viewer-response' }]);
    expect(propsOf(dev, 'VideoName').code).toContain('content-disposition');
    const { bucketName, policy, cors, publicAccessBlock } = propsOf(dev, 'Customers');
    expect(Object.values(publicAccessBlock)).toEqual([true, true, true, true]);
    expect(origins[1].domainName).toBe(`${bucketName}.s3.us-west-2.amazonaws.com`);
    expect(bucketName).not.toBe(propsOf(prod, 'Files').bucketName);
    // Songs of customers are not on the site.
    expect(policy.flatMap(({ Resource }: Statement) => Resource)).toEqual([
      `arn:aws:s3:::${bucketName}/videos/*`,
      `arn:aws:s3:::${bucketName}`,
    ]);
    expect(cors[0].AllowedMethods).toEqual(['PUT']);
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
      .filter(({ Action }: Statement) => Action.some((action) => !/^s3:ListBucket$/.test(action)))
      .flatMap(({ Resource }: Statement) => Resource);
    expect(readable).toEqual([`arn:aws:s3:::${bucketName}/videos/*`]);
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

it('limits the requests of an address, but never those of the worker', () => {
  const [rule, ...others] = JSON.parse(
    JSON.stringify(firewallRules, (key, value) =>
      key === 'SearchString' ? Buffer.from(Object.values(value) as number[]).toString() : value,
    ),
  );
  expect(others).toEqual([]);
  const { ScopeDownStatement: which, AggregateKeyType } = rule.Statement.RateBasedStatement;
  expect(AggregateKeyType).toBe('IP');
  const [api, notBack] = which.AndStatement.Statements;
  const matchOf = ({ ByteMatchStatement: it }: { ByteMatchStatement: Record<string, unknown> }) => [
    ...[it.PositionalConstraint, it.SearchString],
    (it.TextTransformations as { Type: string }[])[0]?.Type,
  ];
  expect(api.OrStatement.Statements.map(matchOf)).toEqual([
    ['STARTS_WITH', '/v1/', 'URL_DECODE'],
    ['EXACTLY', '/mcp', 'URL_DECODE'],
  ]);
  expect(matchOf(notBack.NotStatement.Statement)).toEqual(['STARTS_WITH', '/v1/back/', 'NONE']);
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

  it('only knows the name of the token, which it asks for when it needs it', () => {
    const { env } = propsOf(dev, 'Watcher');
    expect(env.TOKEN_PARAMETER).toBe('/trackmelt/dev/secrets/OPERATOR_TOKEN');
    expect(Object.keys(env).sort()).toEqual([
      ...['ALERTS_TOPIC', 'BACK_FUNCTION', 'PUBLIC_FUNCTION', 'SITE_URL', 'STAGE'],
      ...['STATE_PARAMETER', 'TOKEN_PARAMETER'],
    ]);
  });
});

it('sends an email for each alarm, and when it is over', () => {
  const alarms = Object.values(dev.resources).filter(({ Type }) => Type.endsWith('.Alarm'));
  expect(alarms).toHaveLength(4);
  for (const { Props } of alarms) {
    expect([Props.AlarmActions.length, Props.OKActions.length]).toEqual([1, 1]);
  }
  // Without data there is nobody who listens, or nothing that watches.
  const silent = alarms.filter(({ Props }) => Props.TreatMissingData === 'breaching');
  expect(silent.map(({ Props }) => Props.MetricName).sort()).toEqual([
    'Invocations',
    'NumberOfEmptyReceives',
  ]);
});
