import { CloudWatchClient, GetMetricStatisticsCommand } from '@aws-sdk/client-cloudwatch';
import {
  GetWebFunctionEndpointCommand,
  LambdaWebClient,
  ResourceNotFoundException,
  UpdateWebFunctionEndpointCommand,
} from '@aws-sdk/client-lambda-web';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import {
  GetParameterCommand,
  ParameterNotFound,
  PutParameterCommand,
  SSMClient,
} from '@aws-sdk/client-ssm';
import { z } from 'zod';
import { createLog } from '../../src/log.ts';
import type { Role } from './decide.ts';
import { siteName } from './mails.ts';
import { type Outside, watch } from './watch.ts';

const env = z
  .object({
    STAGE: z.string(),
    PUBLIC_FUNCTION: z.string(),
    BACK_FUNCTION: z.string(),
    DATABASE_ID: z.string(),
    UPLOADS_QUEUE: z.string(),
    STATE_PARAMETER: z.string(),
    TOKEN_PARAMETER: z.string(),
    ALERTS_TOPIC: z.string(),
    SITE_URL: z.url(),
    HAS_FUNCTIONS: z.stringbool(),
  })
  .parse(process.env);
const names: Record<Role, string> = { public: env.PUBLIC_FUNCTION, back: env.BACK_FUNCTION };

const settings = {
  maxAttempts: 2,
  // Nothing here may keep it from turning a function off.
  requestHandler: { connectionTimeout: 2000, requestTimeout: 4000, throwOnRequestTimeout: true },
};
const cloudWatch = new CloudWatchClient(settings);
const lambda = new LambdaWebClient(settings);
const sns = new SNSClient(settings);
const ssm = new SSMClient(settings);

const ENDPOINT = 'default';
/** What a function has if AWS doesn't say how much of it is used. */
const ALL_MB = 2048;

const at = (role: Role) => ({ functionName: names[role], endpointName: ENDPOINT });

async function parameter(name: string): Promise<string | null> {
  try {
    const answer = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    return answer.Parameter?.Value ?? null;
  } catch (error) {
    if (error instanceof ParameterNotFound) return null;
    throw error;
  }
}

/** One number for the whole time. Undefined if there was nothing to count. */
async function readMetric(
  Namespace: string,
  MetricName: string,
  {
    statistic,
    from,
    to,
    dimensions,
  }: {
    statistic: 'Sum' | 'Maximum';
    from: Date;
    to: Date;
    dimensions: Record<string, string>;
  },
): Promise<number | undefined> {
  const { Datapoints = [] } = await cloudWatch.send(
    new GetMetricStatisticsCommand({
      ...{ Namespace, MetricName, Statistics: [statistic] },
      ...{ StartTime: from, EndTime: to, Period: (to.getTime() - from.getTime()) / 1000 },
      Dimensions: Object.entries(dimensions).map(([Name, Value]) => ({ Name, Value })),
    }),
  );
  return Datapoints[0]?.[statistic];
}

const outside: Outside = {
  async findFunction(role) {
    try {
      const { throttleConfig } = await lambda.send(new GetWebFunctionEndpointCommand(at(role)));
      return { rateLimit: throttleConfig?.rateLimit };
    } catch (error) {
      if (error instanceof ResourceNotFoundException) return null;
      throw error;
    }
  },

  async measure(role, from, to) {
    const read = (name: string, statistic: 'Sum' | 'Maximum', endpoint?: string) =>
      readMetric('AWS/Lambda/Web', name, {
        ...{ statistic, from, to },
        dimensions: { FunctionName: names[role], ...(endpoint && { EndpointName: endpoint }) },
      });
    const [cpuMs = 0, activeMs = 0, peakMb = ALL_MB, requests = 0] = await Promise.all([
      read('EnvironmentCPUTime', 'Sum'),
      read('EnvironmentActiveTime', 'Sum'),
      read('EnvironmentMaxMemoryUsage', 'Maximum'),
      read('ExecutedRequests', 'Sum', ENDPOINT),
    ]);
    return { cpuMs, activeMs, peakMb, requests };
  },

  async measureDatabase(from, to) {
    const dimensions = { ClusterId: env.DATABASE_ID };
    const options = { statistic: 'Sum', from, to, dimensions } as const;
    return readMetric('AWS/AuroraDSQL', 'TotalDPU', options);
  },

  async countUploads(from, to) {
    const dimensions = { QueueName: env.UPLOADS_QUEUE };
    const options = { statistic: 'Sum', from, to, dimensions } as const;
    // There is no number while nobody sends anything.
    return (await readMetric('AWS/SQS', 'NumberOfMessagesSent', options)) ?? 0;
  },

  async setRateLimit(role, rateLimit) {
    await lambda.send(
      new UpdateWebFunctionEndpointCommand({ ...at(role), throttleConfig: { rateLimit } }),
    );
  },

  async readState() {
    return JSON.parse((await parameter(env.STATE_PARAMETER)) ?? 'null');
  },

  async writeState(state) {
    const Value = JSON.stringify(state);
    const put = { Name: env.STATE_PARAMETER, Type: 'String', Overwrite: true } as const;
    await ssm.send(new PutParameterCommand({ ...put, Value }));
  },

  async mail({ subject, text }) {
    const Subject = `${siteName(env.STAGE)}: ${subject}`;
    await sns.send(new PublishCommand({ TopicArn: env.ALERTS_TOPIC, Subject, Message: text }));
  },

  async call(path, { body, timeoutMs }) {
    const token = await parameter(env.TOKEN_PARAMETER);
    if (!token) throw new Error('There is no token for the back function');
    const answer = await fetch(new URL(path, env.SITE_URL), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        ...(body && { 'content-type': 'application/json' }),
      },
      ...(body && { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    await answer.body?.cancel();
    if (answer.status !== 200) throw new Error(`${path} answered with ${answer.status}`);
  },
};

export default () =>
  watch(outside, { now: new Date(), log: createLog(), isExpected: env.HAS_FUNCTIONS, names });
