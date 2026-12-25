import { z } from 'zod';
import { APP, type Stage } from './stage.ts';

/** Asks the AWS CLI, and returns what it answers as JSON. */
export type AskAws = (args: string[]) => Promise<unknown>;

const zonesSchema = z.object({
  HostedZones: z.array(
    z.object({
      Id: z.string(),
      Name: z.string(),
      Config: z.object({ PrivateZone: z.boolean().optional() }).optional(),
    }),
  ),
});
const recordSchema = z.object({
  Name: z.string(),
  Type: z.string(),
  AliasTarget: z.object({ DNSName: z.string() }).optional(),
});
const recordsSchema = z.object({ ResourceRecordSets: z.array(recordSchema) });
const distributionsSchema = z
  .array(z.object({ DomainName: z.string(), ARN: z.string() }))
  .nullable();
const tagsSchema = z.object({
  Tags: z.object({
    Items: z.array(z.object({ Key: z.string(), Value: z.string().optional() })).optional(),
  }),
});

const plain = (name: string) => name.toLowerCase().replace(/\.$/, '');

/** The address of this stage's distribution at CloudFront, by the tags that Alchemy gave it. */
async function isOwn(aws: AskAws, stage: Stage, arn: string): Promise<boolean> {
  const answer = await aws(['cloudfront', 'list-tags-for-resource', '--resource', arn]);
  const { Items = [] } = tagsSchema.parse(answer).Tags;
  const tags = new Map(Items.map(({ Key, Value }) => [Key, Value]));
  return tags.get('alchemy::stack') === APP && tags.get('alchemy::stage') === stage;
}

/**
 * Stops if the domain or its www already leads somewhere else. Alchemy would replace such records
 * without asking.
 */
export async function checkDomain(aws: AskAws, stage: Stage, domain: string): Promise<void> {
  const found = await aws(['route53', 'list-hosted-zones-by-name', '--dns-name', domain]);
  const zones = zonesSchema
    .parse(found)
    .HostedZones.filter(({ Name, Config }) => plain(Name) === domain && !Config?.PrivateZone);
  const [zone] = zones;
  if (!zone || zones.length > 1) {
    throw new Error(`The account has ${zones.length} public hosted zones for ${domain}, not 1`);
  }
  const listed = await aws(['route53', 'list-resource-record-sets', '--hosted-zone-id', zone.Id]);
  const records = recordsSchema
    .parse(listed)
    .ResourceRecordSets.filter(
      ({ Name, Type }) =>
        [domain, `www.${domain}`].includes(plain(Name)) && ['A', 'AAAA', 'CNAME'].includes(Type),
    );
  if (records.length === 0) return;
  const query = 'DistributionList.Items[].{DomainName: DomainName, ARN: ARN}';
  const distributions = distributionsSchema.parse(
    await aws(['cloudfront', 'list-distributions', '--query', query]),
  );
  const own = new Map<string, boolean>();
  const others: string[] = [];
  for (const { Name, Type, AliasTarget } of records) {
    const target = plain(AliasTarget?.DNSName ?? '');
    const arn = distributions?.find(({ DomainName }) => plain(DomainName) === target)?.ARN;
    if (arn && !own.has(arn)) own.set(arn, await isOwn(aws, stage, arn));
    if (!arn || !own.get(arn)) others.push(`${plain(Name)} ${Type}`);
  }
  if (others.length > 0) {
    throw new Error(
      `These records lead somewhere else: ${others.join(', ')}. Remove them first, or nothing is deployed`,
    );
  }
}
