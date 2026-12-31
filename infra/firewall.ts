import type { WebACLProps } from '@alchemy.run/aws/WAFv2/WebACL';

/**
 * Requests of one address in five minutes, for the whole site. A tab with five videos in the making sends 1300, the
 * worker 150, and a player one each time someone moves around in a video.
 */
const REQUESTS_PER_ADDRESS = 3000;

/**
 * Only counts. Samples would keep whole requests with the addresses of visitors for three hours, and the privacy page says
 * that nobody does. They are on unless something says otherwise.
 */
export const countOnly = (name: string) => ({
  SampledRequestsEnabled: false,
  CloudWatchMetricsEnabled: true,
  MetricName: name,
});

type Rule = NonNullable<WebACLProps['rules']>[number];

/**
 * CloudFront's free plan takes no rule that looks at the path, or that counts over anything but five minutes, see
 * docs/HOSTING.md. A deploy with one fails. What is blocked here costs nothing, and doesn't count for the plan.
 */
export const firewallRules: Rule[] = [
  {
    Name: 'requests-per-address',
    Priority: 0,
    Action: { Block: {} },
    Statement: {
      RateBasedStatement: {
        ...{ Limit: REQUESTS_PER_ADDRESS, EvaluationWindowSec: 5 * 60, AggregateKeyType: 'IP' },
      },
    },
    VisibilityConfig: countOnly('requests-per-address'),
  },
];
