import { z } from '@hono/zod-openapi';
import { type Preset, presetFilterSchema, presetSchema } from '../presets/catalog.ts';
import { renderSpecSchema, SPEC_DEFAULTS } from '../render/spec.ts';
import { selectionSchema } from '../service/selection.ts';
import type { RenderService } from '../service/service.ts';
import type { SignIn } from '../service/sign-in.ts';
import type { Account, Render } from '../service/store.ts';
import { FREE, FREE_RENDERS_PER_DAY, MAX_UPLOAD_BYTES, PAID } from '../service/tiers.ts';

export const errorSchema = z
  .object({
    error: z.object({
      code: z.string().openapi({ example: 'insufficient_credits' }),
      message: z.string().openapi({ description: 'What went wrong and what to do about it' }),
      details: z.record(z.string(), z.unknown()).optional(),
    }),
  })
  .openapi('Error');

const time = z.iso.datetime();

export const accountSchema = z
  .object({
    id: z.string(),
    credits: z.number().int(),
    creditsOwed: z.number().int().openapi({
      description:
        'Used, but then the payment was refunded or disputed. The next credits go toward these',
    }),
    creditsForSale: z.boolean(),
    freeRendersLeft: z.number().int().openapi({ description: 'In the last 24 hours' }),
  })
  .openapi('Account');

export const offerSchema = z
  .object({
    creditsForSale: z.boolean(),
    newAccount: accountSchema.pick({ credits: true, freeRendersLeft: true }).openapi({
      description: 'What an account made from your address would start with',
    }),
    prices: z
      .array(
        renderSpecSchema.pick({ quality: true, fps: true }).extend({
          credits: z.number(),
          maxSeconds: z.number().openapi({ description: 'How long a song can be for it' }),
          keptDays: z.number().openapi({ description: 'The video is deleted after that' }),
        }),
      )
      .openapi({
        description: 'What a video costs. 0 is free. Only what is listed can be ordered',
      }),
    freeRendersPerDay: z.number().int(),
    maxSeconds: z
      .object({ free: z.number(), paid: z.number() })
      .openapi({ description: 'How long a song can be' }),
    maxUploadBytes: z.number().int(),
  })
  .openapi('Offer');

export const newAccountSchema = z
  .object({
    account: accountSchema,
    apiKey: z.string().openapi({ description: 'Shown once. Send it as a bearer token' }),
  })
  .openapi('NewAccount');

export const uploadSchema = z
  .object({
    id: z.string(),
    url: z.url().openapi({ description: 'PUT the audio file here, as the raw request body' }),
    expiresAt: time,
  })
  .openapi('Upload');

export const createUploadSchema = z
  .strictObject({
    bytes: z
      .number()
      .int()
      .min(1)
      .openapi({
        description: `The size of the file, up to ${MAX_UPLOAD_BYTES} (${MAX_UPLOAD_BYTES / 1024 / 1024} MB). The URL only takes one of exactly this size`,
      }),
  })
  .openapi('NewUpload');

export const createRenderSchema = z
  .strictObject({
    uploadId: z.string(),
    quality: renderSpecSchema.shape.quality.default('720p'),
    fps: renderSpecSchema.shape.fps.default(30),
    presetSeconds: renderSpecSchema.shape.presetSeconds.default(20).openapi({
      description: 'How long each preset is shown',
    }),
    reaction: renderSpecSchema.shape.reaction.unwrap().default(SPEC_DEFAULTS.reaction).openapi({
      description:
        'How much the visuals follow the beat. Try strong if they seem to ignore the drums',
    }),
    transitionSeconds: renderSpecSchema.shape.transitionSeconds
      .unwrap()
      .default(SPEC_DEFAULTS.transitionSeconds)
      .openapi({
        description:
          'How long one preset fades into the next, at most a third of presetSeconds. 0 cuts',
      }),
    presets: selectionSchema.prefault({ mode: 'random' }).openapi({
      description: 'Random presets, optionally filtered, or a list of ids to show in order',
    }),
  })
  .openapi('CreateRender');

export const checkoutSchema = z
  .object({
    url: z.url().openapi({ description: 'Open this in a browser to pay' }),
    credits: z.number().int(),
    usdCents: z.number().int(),
  })
  .openapi('Checkout');

// Signing in on the website

export const sessionSchema = z.object({
  /** Null until someone makes a video or signs in. */
  account: accountSchema.nullable(),
  /** Ways back into the account. Without any, only this browser can use it. */
  signIns: z.array(z.object({ id: z.string(), provider: z.string(), createdAt: time })),
  hasKey: z.boolean(),
  /** Whether people can sign in with Google here. */
  google: z.boolean(),
  /** Whether a key made here is a way back into the account, where there is no other. */
  keysOpenAccounts: z.boolean(),
  /** Whether what `buyer` bought is in this account. Only if that was asked. */
  isBuyer: z.boolean().optional(),
});
export const sessionQuerySchema = z.object({ buyer: z.string().max(100).optional() });
export const signOutQuerySchema = z.strictObject({ everywhere: z.literal('true').optional() });

export const apiKeySchema = newAccountSchema.pick({ apiKey: true });
export const keysSchema = z.strictObject({
  keys: z.array(z.string().max(200)).max(100),
  move: z.boolean().default(false),
});
export const exchangedSchema = z.object({
  /** The account that this opened, if the browser had none. */
  opened: z.string().nullable(),
  /** Which of the keys nobody knows, counted from 0. */
  unknown: z.array(z.number().int()),
  /** Which ones lead to accounts that could be moved into this one, with `move`. */
  others: z.array(z.number().int()),
  /** Which ones belong to accounts that have a sign-in, so that is the way in. */
  needsSignIn: z.array(z.number().int()),
  /** Which ones are only for scripts. */
  forScripts: z.array(z.number().int()),
});

/** What the browser needs, as in the WebAuthn standard. We make it, so nobody has to check it. */
export const passkeyOptionsSchema = z.looseObject({ challenge: z.string() });
const base64url = z.base64url().max(20_000);
const credentialSchema = z.object({
  id: base64url,
  rawId: base64url,
  type: z.literal('public-key'),
  clientExtensionResults: z.object({}),
});
export const passkeySchema = credentialSchema.extend({
  response: z.object({
    clientDataJSON: base64url,
    attestationObject: base64url,
    transports: z.array(z.string().max(50)).max(10).default([]),
  }),
});
export const passkeyProofSchema = credentialSchema.extend({
  response: z.object({
    clientDataJSON: base64url,
    authenticatorData: base64url,
    signature: base64url,
    userHandle: base64url,
  }),
});

export const signInUrlSchema = z.object({ url: z.url() });
export const signInIdSchema = z.object({ provider: z.string(), id: z.string() });
export const createKeyQuerySchema = z.strictObject({ replace: z.literal('true').optional() });
export const googleQuerySchema = z.strictObject({ link: z.literal('true').optional() });
/** Google adds more to this than we need. */
export const googleAnswerSchema = z.object({
  code: z.string().optional(),
  state: z.string().optional(),
});

const presetIds = z.array(presetSchema.shape.id).max(500);
export const retrySchema = z
  .strictObject({
    keep: presetIds.optional().openapi({ description: 'Keep these, replace the others' }),
    drop: presetIds.optional().openapi({ description: 'Replace these, keep the others' }),
  })
  .openapi('Retry', { description: 'Leave both out to replace every preset' });

export const renderSchema = z
  .object({
    id: z.string(),
    uploadId: z.string(),
    status: z.enum(['queued', 'rendering', 'done', 'failed']),
    queuePosition: z.number().int().nullable().openapi({ description: 'How many are ahead of it' }),
    progress: z.number().min(0).max(1).nullable().openapi({
      description: 'How much of the video there is, from 0 to 1. Null once it is done or failed',
    }),
    secondsLeft: z.number().int().nullable().openapi({
      description:
        'A guess at how long until it is done, with the wait in line. Null while rendering is paused',
    }),
    frameUrl: z.string().nullable().openapi({
      description:
        'A small JPEG of the part that is being made, or the cover once it is done. Needs the same key',
    }),
    quality: renderSpecSchema.shape.quality,
    fps: renderSpecSchema.shape.fps,
    presetSeconds: z.number(),
    reaction: renderSpecSchema.shape.reaction.unwrap(),
    transitionSeconds: z.number(),
    durationSeconds: z.number().nullable(),
    presets: z
      .array(z.object({ id: z.string(), name: z.string().nullable(), startSeconds: z.number() }))
      .nullable()
      .openapi({ description: 'In the order shown. Null until rendering starts' }),
    credits: z.number().int().openapi({ description: 'What it cost' }),
    error: z.object({ code: z.string(), message: z.string() }).nullable(),
    videoUrl: z
      .url()
      .nullable()
      .openapi({ description: 'Works for an hour, then ask again. Can redirect' }),
    createdAt: time,
    expiresAt: time.nullable().openapi({ description: 'When the video gets deleted' }),
  })
  .openapi('Render');

export const presetViewSchema = presetSchema
  .omit({ path: true })
  .extend({ thumbnailUrl: z.string() })
  .openapi('Preset');

export const presetQuerySchema = z.strictObject({
  category: z.string().optional().openapi({ description: 'One or more, separated by commas' }),
  search: presetFilterSchema.shape.search,
  seed: z.coerce.number().int().min(0).max(0xffffffff).optional().openapi({
    description: 'Shuffles them. The same number gives the same order, for the next page',
  }),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const toPresetView = ({ path: _, ...preset }: Preset) => ({
  ...preset,
  thumbnailUrl: `/presets/${preset.id}/thumbnail.jpg`,
});

const iso = (ms: number) => new Date(ms).toISOString();

export const toAccountView = async (service: RenderService, account: Account) => ({
  ...account,
  creditsForSale: service.creditsForSale,
  freeRendersLeft: await service.freeRendersLeft(account),
});

export const toSessionView = async (
  service: RenderService,
  signIn: SignIn,
  account: Account | undefined,
): Promise<z.infer<typeof sessionSchema>> => ({
  account: account ? await toAccountView(service, account) : null,
  signIns: account
    ? (await signIn.signIns(account)).map((method) => ({
        ...method,
        createdAt: iso(method.createdAt),
      }))
    : [],
  hasKey: account ? await signIn.hasKey(account) : false,
  google: Boolean(signIn.google),
  keysOpenAccounts: signIn.keysOpenAccounts,
});

export const toOffer = async (
  service: RenderService,
  ip: string,
): Promise<z.infer<typeof offerSchema>> => ({
  creditsForSale: service.creditsForSale,
  newAccount: { credits: await service.startingCredits(ip), freeRendersLeft: FREE_RENDERS_PER_DAY },
  prices: service.prices(),
  freeRendersPerDay: FREE_RENDERS_PER_DAY,
  maxSeconds: { free: FREE.maxDurationSeconds, paid: PAID.maxDurationSeconds },
  maxUploadBytes: MAX_UPLOAD_BYTES,
});

export const toUploadView = (upload: Awaited<ReturnType<RenderService['createUpload']>>) => ({
  ...upload,
  expiresAt: iso(upload.expiresAt),
});

export async function toRenderView(
  service: RenderService,
  render: Render,
): Promise<z.infer<typeof renderSchema>> {
  const { spec } = render;
  const progress = await service.progress(render);
  const frame = `/v1/renders/${render.id}/frame.jpg`;
  return {
    id: render.id,
    uploadId: render.uploadId,
    status: render.status,
    queuePosition: await service.queuePosition(render),
    progress: progress && Math.round(progress.made * 1000) / 1000,
    secondsLeft: progress?.secondsLeft ?? null,
    frameUrl: progress?.made
      ? `${frame}?at=${Math.round(progress.made * 1000)}`
      : (await service.hasCover(render))
        ? frame
        : null,
    ...spec,
    reaction: spec.reaction ?? SPEC_DEFAULTS.reaction,
    transitionSeconds: spec.transitionSeconds ?? SPEC_DEFAULTS.transitionSeconds,
    durationSeconds: render.durationSeconds,
    presets:
      render.presets?.map((id, i) => ({
        id,
        name: service.catalog.get(id)?.name ?? null,
        startSeconds: i * spec.presetSeconds,
      })) ?? null,
    credits: render.credits,
    error: render.error,
    videoUrl: service.videoUrl(render),
    createdAt: iso(render.createdAt),
    expiresAt: render.expiresAt === null ? null : iso(render.expiresAt),
  };
}

export const toRenderViews = (service: RenderService, renders: Render[]) =>
  Promise.all(renders.map((render) => toRenderView(service, render)));
