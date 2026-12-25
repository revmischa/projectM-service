import { z } from 'zod';

export const stageSchema = z.enum(['dev', 'prod']);
export type Stage = z.infer<typeof stageSchema>;

/**
 * What differs between the two. They share the bucket with the files, which belongs to `prod`:
 * `dev` only adds to it. Everything else each has for itself.
 *
 * What Alchemy knows about `dev` is in a folder on the computer that deploys it. A bucket for that
 * comes with a key, for $1 a month, and there are no secrets in it to encrypt.
 */
export const STAGES = {
  /** At an address of CloudFront's, and gone again with `pnpm site destroy dev`. */
  dev: { domain: null, isProtected: false, ownsFiles: false, hasLocalState: true },
  prod: { domain: 'trackmelt.com', isProtected: true, ownsFiles: true, hasLocalState: false },
} as const satisfies Record<
  Stage,
  { domain: string | null; isProtected: boolean; ownsFiles: boolean; hasLocalState: boolean }
>;

export const APP = 'trackmelt';
/** The bucket with the files of both stages. The name is known before there is anything. */
export const filesBucketName = ({ account, region }: { account: string; region: string }) =>
  `${APP}-files-${account}-${region}`;
export const stateStoreName = (stage: Stage) => `${APP}-${stage}`;

/** What a resource is for. The bucket with the files is `media`, since the page in it is small. */
export type Part = 'page' | 'media' | 'state' | 'budget';
/** On everything that takes tags, so that the bill can be split by them. */
export const tagsFor = (stage: Stage, part: Part) => ({ app: APP, stage, part });

export const siteUrl = (address: string, domain: string | null) => `https://${domain ?? address}`;
