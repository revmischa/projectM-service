import type { WebACLProps } from '@alchemy.run/aws/WAFv2/WebACL';

/** The free plan of CloudFront counts for so long. A short rush is fine, one that goes on all day isn't. */
const WINDOW_SECONDS = 5 * 60;

/**
 * Requests of one address in five minutes. The service allows 600 in a minute and answers with a reason, but each
 * copy of it counts by itself, and an answer costs something too.
 */
const LIMITS = {
  /** A tab with five videos in the making sends 260 in a minute. */
  service: 2000,
  /** The worker sends about 30 in a minute, and Stripe and the watcher far fewer. */
  back: 1000,
  /** A player asks again each time someone moves around in a video. */
  videos: 3000,
  /** For each link to send a song, from everywhere together. One is enough, and the others are for a bad connection. */
  upload: 10,
};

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
type Statement = NonNullable<Rule['Statement']>;

/**
 * CloudFront tidies up a path to choose where it goes, and sends it on as it came. The firewall sees it as it came
 * too, so what belongs to a rule may be anywhere in it.
 */
const path = (
  text: string,
  how: 'CONTAINS' | 'STARTS_WITH' = 'CONTAINS',
  change: 'URL_DECODE' | 'NONE' = 'URL_DECODE',
): Statement => ({
  ByteMatchStatement: {
    SearchString: new TextEncoder().encode(text),
    FieldToMatch: { UriPath: {} },
    TextTransformations: [{ Priority: 0, Type: change }],
    PositionalConstraint: how,
  },
});

const limitPerAddress = (
  name: string,
  Priority: number,
  Limit: number,
  which: Statement,
): Rule => ({
  Name: name,
  Priority,
  Action: { Block: {} },
  Statement: {
    RateBasedStatement: {
      ...{ Limit, EvaluationWindowSec: WINDOW_SECONDS, AggregateKeyType: 'IP' },
      ScopeDownStatement: which,
    },
  },
  VisibilityConfig: countOnly(name),
});

/** The plan allows five. What is blocked here costs nothing, and doesn't count for the plan. */
export const firewallRules: Rule[] = [
  limitPerAddress('requests-per-address', 0, LIMITS.service, {
    AndStatement: {
      Statements: [
        { OrStatement: { Statements: [path('/v1/'), path('/mcp')] } },
        // Only what the next rule surely counts.
        { NotStatement: { Statement: path('/v1/back/', 'STARTS_WITH', 'NONE') } },
      ],
    },
  }),
  // On its own, so that visitors next to the worker don't use up what it needs.
  limitPerAddress('back-per-address', 1, LIMITS.back, path('/v1/back/')),
  limitPerAddress('videos-per-address', 2, LIMITS.videos, path('/videos/')),
  // S3 charges for each request that a link is used for. Each link has a path of its own.
  {
    Name: 'uses-per-upload',
    Priority: 3,
    Action: { Block: {} },
    Statement: {
      RateBasedStatement: {
        ...{ Limit: LIMITS.upload, EvaluationWindowSec: WINDOW_SECONDS },
        AggregateKeyType: 'CUSTOM_KEYS',
        CustomKeys: [
          {
            UriPath: {
              TextTransformations: [
                { Priority: 0, Type: 'URL_DECODE' },
                { Priority: 1, Type: 'NORMALIZE_PATH' },
              ],
            },
          },
        ],
        ScopeDownStatement: path('/videos/upload/'),
      },
    },
    VisibilityConfig: countOnly('uses-per-upload'),
  },
];
