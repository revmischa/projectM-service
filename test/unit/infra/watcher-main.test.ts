import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { LambdaWebClient, ResourceNotFoundException } from '@aws-sdk/client-lambda-web';
import { SNSClient } from '@aws-sdk/client-sns';
import { ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Input = Record<string, unknown>;
/** What was asked of AWS, by the name of the command, and what it says. */
let asked: { name: string; input: Input }[] = [];
let answers: Record<string, (input: Input) => object> = {};
const askedFor = (name: string) =>
  asked.filter((command) => command.name === `${name}Command`).map(({ input }) => input);
const missing = { message: 'There is none', $metadata: {} };

const run = async () => {
  vi.resetModules();
  const { default: handler } = await import('../../../infra/watcher/main.ts');
  await handler();
};

beforeEach(() => {
  asked = [];
  answers = {};
  const env = {
    AWS_REGION: 'us-west-2',
    STAGE: 'dev',
    PUBLIC_FUNCTION: 'visitors',
    BACK_FUNCTION: 'videos',
    DATABASE_ID: 'cluster',
    UPLOADS_QUEUE: 'songs',
    STATE_PARAMETER: '/state',
    TOKEN_PARAMETER: '/token',
    ALERTS_TOPIC: 'arn:aws:sns:us-west-2:111122223333:alerts',
    SITE_URL: 'https://site.example',
    HAS_FUNCTIONS: 'false',
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.useFakeTimers({ now: new Date('2026-12-25T10:00:00Z'), toFake: ['Date'] });
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const send = async (command: { constructor: { name: string }; input: Input }) => {
    const { name } = command.constructor;
    asked.push({ name, input: command.input });
    return answers[name.replace(/Command$/, '')]?.(command.input) ?? {};
  };
  for (const client of [CloudWatchClient, LambdaWebClient, SNSClient, SSMClient]) {
    vi.spyOn(client.prototype, 'send').mockImplementation(send as never);
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('does nothing where there is nothing yet', async () => {
  answers = {
    GetWebFunctionEndpoint: () => {
      throw new ResourceNotFoundException(missing);
    },
    GetParameter: () => {
      throw new ParameterNotFound(missing);
    },
  };
  await run();
  const names = new Set(asked.map(({ name }) => name));
  expect([...names].sort()).toEqual(['GetParameterCommand', 'GetWebFunctionEndpointCommand']);
});

it('fails where there have to be functions', async () => {
  vi.stubEnv('HAS_FUNCTIONS', 'true');
  answers = {
    // What AWS says for a function that isn't there, and for one without this endpoint.
    GetWebFunctionEndpoint: () => {
      throw new ResourceNotFoundException(missing);
    },
  };
  await expect(run()).rejects.toThrow('There is no function for public');
});

it('adds up the day in UTC, and turns off the function that cost too much', async () => {
  const fetched = vi.fn(async () => new Response('', { status: 200 }));
  vi.stubGlobal('fetch', fetched);
  answers = {
    GetWebFunctionEndpoint: () => ({ throttleConfig: { rateLimit: 100 } }),
    GetParameter: ({ Name }) => {
      if (Name === '/token') return { Parameter: { Value: 'operator' } };
      throw new ParameterNotFound(missing);
    },
    // A dollar is about 36,100 seconds of one CPU.
    GetMetricStatistics: ({ Dimensions, MetricName }) => {
      const isPublic = JSON.stringify(Dimensions).includes('visitors');
      if (MetricName === 'EnvironmentMaxMemoryUsage') return { Datapoints: [{ Maximum: 300 }] };
      if (MetricName !== 'EnvironmentCPUTime') return { Datapoints: [{ Sum: 1 }] };
      return { Datapoints: [{ Sum: isPublic ? 37_000_000 : 1 }] };
    },
  };
  await run();
  expect(askedFor('UpdateWebFunctionEndpoint')).toEqual([
    { functionName: 'visitors', endpointName: 'default', throttleConfig: { rateLimit: 0 } },
  ]);
  expect(askedFor('GetMetricStatistics')).toHaveLength(10);
  const isQueue = ({ Namespace }: Input) => Namespace === 'AWS/SQS';
  expect(askedFor('GetMetricStatistics').filter(isQueue)).toMatchObject([
    {
      ...{ MetricName: 'NumberOfMessagesSent', Statistics: ['Sum'], Period: 86_400 },
      Dimensions: [{ Name: 'QueueName', Value: 'songs' }],
    },
  ]);
  const isDatabase = ({ Namespace }: Input) => Namespace === 'AWS/AuroraDSQL';
  expect(askedFor('GetMetricStatistics').filter(isDatabase)).toEqual([
    {
      ...{ Namespace: 'AWS/AuroraDSQL', MetricName: 'TotalDPU', Statistics: ['Sum'] },
      ...{ StartTime: new Date('2026-12-25T00:00:00Z'), Period: 86_400 },
      EndTime: new Date('2026-12-26T00:00:00Z'),
      Dimensions: [{ Name: 'ClusterId', Value: 'cluster' }],
    },
  ]);
  for (const input of askedFor('GetMetricStatistics').filter(
    (it) => !isDatabase(it) && !isQueue(it),
  )) {
    expect(input).toMatchObject({
      Namespace: 'AWS/Lambda/Web',
      StartTime: new Date('2026-12-25T00:00:00Z'),
      EndTime: new Date('2026-12-26T00:00:00Z'),
      Period: 86_400,
    });
    // AWS only has the requests by endpoint, and everything else only without.
    const names = (input.Dimensions as { Name: string }[]).map(({ Name }) => Name);
    const isRequests = input.MetricName === 'ExecutedRequests';
    expect(names).toEqual(isRequests ? ['FunctionName', 'EndpointName'] : ['FunctionName']);
  }
  expect(askedFor('Publish')).toEqual([
    expect.objectContaining({
      Subject: 'Trackmelt test site: closed to visitors until midnight UTC',
    }),
  ]);
  expect(fetched).toHaveBeenCalledWith(
    new URL('https://site.example/v1/back/pause'),
    expect.objectContaining({
      method: 'POST',
      headers: { authorization: 'Bearer operator', 'content-type': 'application/json' },
      body: '{"until":"2026-12-26T00:00:00.000Z"}',
    }),
  );
  const state = JSON.parse(String(askedFor('PutParameter').at(-1)?.Value));
  expect(state).toMatchObject({ off: { public: '2026-12-25' }, paused: '2026-12-25' });
});

it('tells no number for the database from none used', async () => {
  answers = {
    GetWebFunctionEndpoint: () => ({ throttleConfig: { rateLimit: 100 } }),
    GetParameter: () => ({
      // 40 minutes ago.
      Parameter: {
        Value: '{"cleanUp":{"tried":1798190400000,"done":1798190400000,"first":1798190400000}}',
      },
    }),
    GetMetricStatistics: ({ Namespace }) =>
      Namespace === 'AWS/AuroraDSQL' ? { Datapoints: [] } : {},
  };
  vi.setSystemTime(new Date(1798190400000 + 40 * 60_000));
  await expect(run()).rejects.toThrow('No use of the database is measured');
});

it('takes any other answer than 200 for a failure', async () => {
  vi.stubGlobal('fetch', async () => new Response('', { status: 503 }));
  answers = {
    GetWebFunctionEndpoint: () => ({ throttleConfig: { rateLimit: 100 } }),
    GetParameter: ({ Name }) => ({ Parameter: { Value: Name === '/token' ? 'operator' : '{}' } }),
    // More than half of a dollar. Of 20 million requests, it would be six.
    GetMetricStatistics: ({ MetricName }) => ({
      Datapoints: [{ Sum: MetricName === 'EnvironmentCPUTime' ? 20_000_000 : 1, Maximum: 300 }],
    }),
  };
  await expect(run()).rejects.toThrow('/v1/back/pause answered with 503');
});
