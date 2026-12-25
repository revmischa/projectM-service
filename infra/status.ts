import { z } from 'zod';
import type { AskAws } from './dns.ts';
import { APP, type Stage } from './stage.ts';

export interface Watched {
  stage: Stage;
  distributionId: string;
  /** The names of the functions at CloudFront. */
  functions: readonly string[];
}

const pointsSchema = z.object({
  Datapoints: z.array(
    z.object({ Timestamp: z.string(), Sum: z.number().optional(), Average: z.number().optional() }),
  ),
});
const costsSchema = z.object({
  ResultsByTime: z.array(
    z.object({
      Groups: z.array(
        z.object({
          Keys: z.array(z.string()),
          Metrics: z.object({ UnblendedCost: z.object({ Amount: z.string() }) }),
        }),
      ),
    }),
  ),
});

const DAY_SECONDS = 86_400;
const dateOf = (time: Date) => time.toISOString().slice(0, 10);

/** By day, since the start of the month. */
async function readMetric(
  aws: AskAws,
  now: Date,
  name: string,
  statistic: 'Sum' | 'Average',
  dimension: string,
): Promise<Map<number, number>> {
  const answer = await aws([
    ...['cloudwatch', 'get-metric-statistics', '--region', 'us-east-1'],
    ...['--namespace', 'AWS/CloudFront', '--metric-name', name, '--statistics', statistic],
    ...['--start-time', `${dateOf(now).slice(0, 7)}-01T00:00:00Z`, '--end-time', now.toISOString()],
    ...['--period', String(DAY_SECONDS), '--dimensions', dimension, 'Name=Region,Value=Global'],
  ]);
  const points = pointsSchema.parse(answer).Datapoints;
  return new Map(points.map((point) => [Date.parse(point.Timestamp), point[statistic] ?? 0]));
}

const sum = (values: Iterable<number>) => [...values].reduce((a, b) => a + b, 0);

/** AWS gives the errors of a day in percent, and a day with more requests counts more. */
function errorsOf(rates: Map<number, number>, requests: Map<number, number>): number {
  return sum([...rates].map(([day, rate]) => (rate / 100) * (requests.get(day) ?? 0)));
}

/** What each part has cost this month, before credits, as in the budget. */
async function readCosts(aws: AskAws, stage: Stage, now: Date): Promise<Map<string, number>> {
  const tag = (Key: string, value: string) => ({ Tags: { Key, Values: [value] } });
  const filter = {
    And: [
      tag('app', APP),
      tag('stage', stage),
      { Not: { Dimensions: { Key: 'RECORD_TYPE', Values: ['Credit', 'Refund'] } } },
    ],
  };
  const tomorrow = new Date(now.getTime() + DAY_SECONDS * 1000);
  const answer = await aws([
    ...['ce', 'get-cost-and-usage', '--region', 'us-east-1', '--granularity', 'MONTHLY'],
    ...['--time-period', `Start=${dateOf(now).slice(0, 7)}-01,End=${dateOf(tomorrow)}`],
    ...['--metrics', 'UnblendedCost', '--group-by', 'Type=TAG,Key=part'],
    ...['--filter', JSON.stringify(filter)],
  ]);
  const groups = costsSchema.parse(answer).ResultsByTime.flatMap(({ Groups }) => Groups);
  return new Map(
    groups.map(({ Keys: [key = ''], Metrics }) => [
      key.replace('part$', ''),
      Number(Metrics.UnblendedCost.Amount),
    ]),
  );
}

const dollars = (amount: number) => `$${amount.toFixed(2)}`;
const percent = (part: number, all: number) => `${((all ? part / all : 0) * 100).toFixed(2)}%`;

/** What the site served and cost since the start of the month, in UTC. */
export async function report(
  aws: AskAws,
  { stage, distributionId, functions }: Watched,
  now = new Date(),
): Promise<string> {
  const site = `Name=DistributionId,Value=${distributionId}`;
  const requests = await readMetric(aws, now, 'Requests', 'Sum', site);
  const bytes = await readMetric(aws, now, 'BytesDownloaded', 'Sum', site);
  const notFound = errorsOf(await readMetric(aws, now, '4xxErrorRate', 'Average', site), requests);
  const failed = errorsOf(await readMetric(aws, now, '5xxErrorRate', 'Average', site), requests);
  let broken = 0;
  for (const name of functions) {
    for (const metric of ['FunctionExecutionErrors', 'FunctionThrottles']) {
      const all = await readMetric(aws, now, metric, 'Sum', `Name=FunctionName,Value=${name}`);
      broken += sum(all.values());
    }
  }
  const total = sum(requests.values());
  const costs = await readCosts(aws, stage, now);
  const parts = [...costs].map(([part, amount]) => `  ${part.padEnd(16)}${dollars(amount)}`);
  return [
    `${APP} ${stage}, ${dateOf(now).slice(0, 7)} until now`,
    `  Requests        ${total.toLocaleString('en-US')}`,
    `  Sent            ${(sum(bytes.values()) / 1e9).toFixed(2)} GB`,
    `  Errors, 4xx     ${percent(notFound, total)}`,
    `  Errors, 5xx     ${percent(failed, total)}`,
    `  Function errors ${broken.toLocaleString('en-US')}`,
    'Spending, up to a day old, before credits',
    ...(parts.length > 0 ? parts : ['  Nothing with our tags. Are they switched on in billing?']),
    `  Total           ${dollars(sum(costs.values()))}`,
    'Asking for the spending cost $0.01',
  ].join('\n');
}
