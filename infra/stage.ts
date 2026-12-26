import { z } from 'zod';

export const stageSchema = z.enum(['dev', 'prod']);
export type Stage = z.infer<typeof stageSchema>;

/**
 * What differs between the two. They share the bucket with the files, which belongs to `prod`:
 * `dev` only adds to it. Everything else each has for itself.
 *
 * What Alchemy knows about `dev` is in a folder on the computer that deploys it. A bucket for that
 * comes with a key, for $1 a month, and there are no secrets in it to encrypt.
 *
 * `hasApi` is for what the service needs there, see `infra/api.ts`. `prod` only has the page until that
 * is switched on.
 */
export const STAGES = {
  /** At an address of CloudFront's, and gone again with `pnpm site destroy dev`. */
  dev: {
    ...{ domain: null, isProtected: false, ownsFiles: false },
    ...{ hasLocalState: true, hasApi: true },
  },
  prod: {
    ...{ domain: 'trackmelt.com', isProtected: true, ownsFiles: true },
    ...{ hasLocalState: false, hasApi: false },
  },
} as const satisfies Record<
  Stage,
  {
    domain: string | null;
    isProtected: boolean;
    ownsFiles: boolean;
    hasLocalState: boolean;
    hasApi: boolean;
  }
>;

export const APP = 'trackmelt';
/** The bucket with the files of both stages. The name is known before there is anything. */
export const filesBucketName = ({ account, region }: { account: string; region: string }) =>
  `${APP}-files-${account}-${region}`;
export const stateStoreName = (stage: Stage) => `${APP}-${stage}`;

/**
 * The bucket with songs and videos of customers. Each stage has its own: the service deletes what its
 * database doesn't know, so in a common one, one stage would delete what belongs to the other.
 */
export const customerBucketName = (
  stage: Stage,
  { account, region }: { account: string; region: string },
) => `${APP}-customers-${stage}-${account}-${region}`;
/** Where the page of a stage sends songs. None if it takes no songs yet. */
export const fileOriginsOf = (stage: Stage, place: { account: string; region: string }) =>
  STAGES[stage].hasApi
    ? [`https://${customerBucketName(stage, place)}.s3.${place.region}.amazonaws.com`]
    : [];
/** The two Web Functions. The watcher goes by these names, so they have to be made with them. */
export const functionNames = (stage: Stage) => ({
  public: `${APP}-${stage}-public`,
  back: `${APP}-${stage}-back`,
});

export const queueName = (stage: Stage) => `${APP}-${stage}-work`;
/** The role that lets the worker listen to the queue. */
export const listenerName = (stage: Stage) => `${APP}-${stage}-listener`;
export const listenerArn = (stage: Stage, account: string) =>
  `arn:aws:iam::${account}:role/${listenerName(stage)}`;
/** What each function signs in to the database as. */
export const LOGINS = { public: 'visitors', back: 'back' } as const;

/** What a resource is for. The bucket with the files is `media`, since the page in it is small. */
export type Part = 'page' | 'media' | 'state' | 'budget' | 'api' | 'videos' | 'mail';
/** On everything that takes tags, so that the bill can be split by them. */
export const tagsFor = (stage: Stage, part: Part) => ({ app: APP, stage, part });

export const siteUrl = (address: string, domain: string | null) => `https://${domain ?? address}`;
