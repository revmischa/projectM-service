import { z } from '@hono/zod-openapi';
import { type Preset, presetFilterSchema, presetSchema } from '../presets/catalog.ts';
import { QUALITIES, type Quality, renderSpecSchema } from '../render/spec.ts';
import { selectionSchema } from '../service/selection.ts';
import type { RenderService } from '../service/service.ts';
import type { Account, Render } from '../service/store.ts';
import {
  creditCost,
  FREE,
  FREE_RENDERS_PER_DAY,
  MAX_UPLOAD_BYTES,
  PAID,
} from '../service/tiers.ts';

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
      .array(renderSpecSchema.pick({ quality: true, fps: true }).extend({ credits: z.number() }))
      .openapi({ description: 'What a video costs. 0 is free' }),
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
    maxBytes: z.number().int(),
    expiresAt: time,
  })
  .openapi('Upload');

export const createRenderSchema = z
  .strictObject({
    uploadId: z.string(),
    quality: renderSpecSchema.shape.quality.default('720p'),
    fps: renderSpecSchema.shape.fps.default(30),
    presetSeconds: renderSpecSchema.shape.presetSeconds.default(20).openapi({
      description: 'How long each preset is shown',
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
    quality: renderSpecSchema.shape.quality,
    fps: renderSpecSchema.shape.fps,
    presetSeconds: z.number(),
    durationSeconds: z.number().nullable(),
    presets: z
      .array(z.object({ id: z.string(), name: z.string().nullable(), startSeconds: z.number() }))
      .nullable()
      .openapi({ description: 'In the order shown. Null until rendering starts' }),
    credits: z.number().int().openapi({ description: 'What it cost' }),
    error: z.object({ code: z.string(), message: z.string() }).nullable(),
    videoUrl: z.url().nullable().openapi({ description: 'Works for an hour, then ask again' }),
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
  thumbnailUrl: `/v1/presets/${preset.id}/thumbnail.jpg`,
});

const iso = (ms: number) => new Date(ms).toISOString();

export const toAccountView = (service: RenderService, account: Account) => ({
  ...account,
  creditsForSale: service.creditsForSale,
  freeRendersLeft: service.freeRendersLeft(account),
});

export const toOffer = (service: RenderService, ip: string): z.infer<typeof offerSchema> => ({
  creditsForSale: service.creditsForSale,
  newAccount: { credits: service.startingCredits(ip), freeRendersLeft: FREE_RENDERS_PER_DAY },
  prices: (Object.keys(QUALITIES) as Quality[]).flatMap((quality) =>
    ([30, 60] as const).map((fps) => ({ quality, fps, credits: creditCost({ quality, fps }) })),
  ),
  freeRendersPerDay: FREE_RENDERS_PER_DAY,
  maxSeconds: { free: FREE.maxDurationSeconds, paid: PAID.maxDurationSeconds },
  maxUploadBytes: MAX_UPLOAD_BYTES,
});

export const toUploadView = (upload: ReturnType<RenderService['createUpload']>) => ({
  ...upload,
  expiresAt: iso(upload.expiresAt),
});

export function toRenderView(service: RenderService, render: Render): z.infer<typeof renderSchema> {
  const { spec } = render;
  return {
    id: render.id,
    uploadId: render.uploadId,
    status: render.status,
    queuePosition: service.queuePosition(render),
    ...spec,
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
