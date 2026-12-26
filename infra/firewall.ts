import type { WebACLProps } from '@alchemy.run/aws/WAFv2/WebACL';

/**
 * Requests of one address in a minute. The service allows 600 and answers with a reason, but each copy of it
 * counts by itself. This is for those that don't stop, and never gets as far as the service.
 */
const REQUESTS_PER_MINUTE = 900;

type Rule = NonNullable<WebACLProps['rules']>[number];
type Statement = NonNullable<Rule['Statement']>;

const path = (
  text: string,
  how: 'STARTS_WITH' | 'EXACTLY',
  change: 'URL_DECODE' | 'NONE' = 'URL_DECODE',
): Statement => ({
  ByteMatchStatement: {
    SearchString: new TextEncoder().encode(text),
    FieldToMatch: { UriPath: {} },
    TextTransformations: [{ Priority: 0, Type: change }],
    PositionalConstraint: how,
  },
});

/** For the API. The worker, Stripe and the watcher come from few addresses and are never to be blocked. */
export const firewallRules: Rule[] = [
  {
    Name: 'requests-per-address',
    Priority: 0,
    Action: { Block: {} },
    Statement: {
      RateBasedStatement: {
        Limit: REQUESTS_PER_MINUTE,
        EvaluationWindowSec: 60,
        AggregateKeyType: 'IP',
        ScopeDownStatement: {
          AndStatement: {
            Statements: [
              {
                OrStatement: { Statements: [path('/v1/', 'STARTS_WITH'), path('/mcp', 'EXACTLY')] },
              },
              // Only as CloudFront sees it too, or `/v1/%62ack/` would get past this and still reach the API.
              { NotStatement: { Statement: path('/v1/back/', 'STARTS_WITH', 'NONE') } },
            ],
          },
        },
      },
    },
    VisibilityConfig: {
      SampledRequestsEnabled: true,
      CloudWatchMetricsEnabled: true,
      MetricName: 'requests-per-address',
    },
  },
];
