import { describe, expect, it } from 'vitest';
import { type AskAws, checkDomain } from '../../../infra/dns.ts';
import { checkPlace, readSettings } from '../../../infra/settings.ts';
import { report } from '../../../infra/status.ts';

const env = {
  SITE_AWS_ACCOUNT_ID: '111122223333',
  SITE_AWS_REGION: 'us-west-2',
  SITE_ALERT_EMAIL: 'costs@example.com',
};

describe('the settings', () => {
  it('have to be there, and say which one is not', () => {
    expect(readSettings(env)).toEqual(env);
    for (const name of Object.keys(env)) {
      expect(() => readSettings({ ...env, [name]: undefined })).toThrow(name);
    }
  });

  it('have to match what the AWS CLI uses', () => {
    const right = { account: '111122223333', region: 'us-west-2' };
    expect(() => checkPlace(env, right)).not.toThrow();
    expect(() => checkPlace(env, { ...right, account: '444455556666' })).toThrow('another account');
    expect(() => checkPlace(env, { ...right, region: 'eu-west-1' })).toThrow('eu-west-1');
    expect(() => checkPlace(env, { ...right, region: null })).toThrow('no region');
  });
});

describe('the domain', () => {
  const zone = { Id: '/hostedzone/Z1', Name: 'site.test.', Config: { PrivateZone: false } };
  const alias = (Name: string, DNSName: string, Type = 'A') => ({
    ...{ Name, Type, AliasTarget: { DNSName } },
  });
  const account =
    (records: object[], stage = 'prod', zones = [zone]): AskAws =>
    async ([, command = '']) => {
      const Items = Object.entries({ 'alchemy::stack': 'trackmelt', 'alchemy::stage': stage });
      const answers: Record<string, unknown> = {
        'list-hosted-zones-by-name': { HostedZones: zones },
        'list-resource-record-sets': { ResourceRecordSets: records },
        'list-distributions': [{ DomainName: 'd1.cloudfront.net', ARN: 'arn:1' }],
        'list-tags-for-resource': {
          Tags: { Items: Items.map(([Key, Value]) => ({ Key, Value })) },
        },
      };
      return answers[command];
    };
  const look = (aws: AskAws) => checkDomain(aws, 'prod', 'site.test');

  it('may lead nowhere, or to this site', async () => {
    const mail = { Name: 'site.test.', Type: 'MX' };
    await look(account([mail, { Name: 'api.site.test.', Type: 'A' }]));
    const own = ['site.test.', 'www.site.test.'].map((name) => alias(name, 'd1.cloudfront.net.'));
    await look(account([mail, ...own]));
  });

  it('stops when it leads anywhere else', async () => {
    const plain = { Name: 'site.test.', Type: 'A' };
    await expect(look(account([plain]))).rejects.toThrow('site.test A');
    const www = { Name: 'www.site.test.', Type: 'CNAME' };
    await expect(look(account([www]))).rejects.toThrow('www.site.test CNAME');
    const other = alias('site.test.', 'd2.cloudfront.net.', 'AAAA');
    await expect(look(account([other]))).rejects.toThrow('site.test AAAA');
    const ofDev = account([alias('site.test.', 'd1.cloudfront.net.')], 'dev');
    await expect(look(ofDev)).rejects.toThrow('site.test A');
  });

  it('needs exactly one public zone', async () => {
    await expect(look(account([], 'prod', []))).rejects.toThrow('has 0 public hosted zones');
    await expect(look(account([], 'prod', [zone, zone]))).rejects.toThrow('has 2 public');
    const hidden = { ...zone, Config: { PrivateZone: true } };
    await look(account([], 'prod', [zone, hidden]));
  });
});

describe('the status', () => {
  const now = new Date('2026-12-25T12:00:00Z');
  const watched = { stage: 'dev', distributionId: 'E1', functions: ['f'] } as const;
  const answer =
    (groups: object[], asked: string[][] = []): AskAws =>
    async (args) => {
      asked.push(args);
      if (args[0] === 'ce') return { ResultsByTime: [{ Groups: groups }] };
      const day = (date: string, value: number) => ({
        ...{ Timestamp: `2026-12-${date}T00:00:00+00:00`, Sum: value, Average: value },
      });
      const values: Record<string, [number, number]> = {
        ...{ Requests: [900, 100], BytesDownloaded: [2e9, 5e8], FunctionExecutionErrors: [1, 2] },
        ...{ '4xxErrorRate': [10, 50], '5xxErrorRate': [0, 10], FunctionThrottles: [0, 0] },
      };
      const [first, second] = values[args[args.indexOf('--metric-name') + 1] ?? ''] ?? [0, 0];
      return { Datapoints: [day('02', second), day('01', first)] };
    };
  const cost = (part: string, Amount: string) => ({
    ...{ Keys: [`part$${part}`], Metrics: { UnblendedCost: { Amount } } },
  });

  it('adds up what was served, and what each part costs', async () => {
    const asked: string[][] = [];
    const costs = [cost('state', '0.806'), cost('media', '0.021')];
    const text = await report(answer(costs, asked), watched, now);
    expect(text.split('\n').map((line) => line.trim().replace(/\s{2,}/g, ' '))).toEqual([
      'trackmelt dev, 2026-12 until now',
      'Requests 1,000',
      'Sent 2.50 GB',
      // 90 of 900, and 50 of 100.
      'Errors, 4xx 14.00%',
      'Errors, 5xx 1.00%',
      'Function errors 3',
      'Spending, up to a day old, before credits',
      'state $0.81',
      'media $0.02',
      'Total $0.83',
      'Asking for the spending cost $0.01',
    ]);
    // Each question about costs is paid for.
    expect(asked.filter(([service]) => service === 'ce')).toHaveLength(1);
    expect(asked.flat()).toContain('Start=2026-12-01,End=2026-12-26');
  });

  it('says when the tags count nothing', async () => {
    expect(await report(answer([]), watched, now)).toContain('Are they switched on in billing?');
  });
});
