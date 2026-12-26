import { z } from 'zod';

export const QUALITIES = {
  '720p': { width: 1280, height: 720, maxKbps: { 30: 8_000, 60: 12_000 } },
  '1080p': { width: 1920, height: 1080, maxKbps: { 30: 16_000, 60: 24_000 } },
  '4k': { width: 3840, height: 2160, maxKbps: { 30: 45_000, 60: 60_000 } },
} as const;

/** What a renderer needs to know, apart from the audio and the preset files. */
export const renderSpecSchema = z.object({
  quality: z.enum(['720p', '1080p', '4k']),
  fps: z.union([z.literal(30), z.literal(60)]),
  /** Seconds each preset is shown before switching to the next. */
  presetSeconds: z.number().min(3).max(600),
  // Videos from before these two were added don't have them.
  /** How much the visuals follow the beat. */
  reaction: z.enum(['normal', 'strong']).optional(),
  /** How long one preset fades into the next. At most a third of the time each is shown. */
  transitionSeconds: z.number().min(0).max(10).optional(),
});

export const SPEC_DEFAULTS = { reaction: 'normal', transitionSeconds: 3 } as const;

export type Quality = keyof typeof QUALITIES;
export type RenderSpec = z.infer<typeof renderSpecSchema>;

/** From the smallest to this one. */
export function qualitiesUpTo(best: Quality): Quality[] {
  const all = renderSpecSchema.shape.quality.options;
  return all.slice(0, all.indexOf(best) + 1);
}

export interface VideoFormat {
  width: number;
  height: number;
  fps: number;
  maxKbps: number;
}

export function videoFormat({ quality, fps }: Pick<RenderSpec, 'quality' | 'fps'>): VideoFormat {
  const { width, height, maxKbps } = QUALITIES[quality];
  return { width, height, fps, maxKbps: maxKbps[fps] };
}

const AUDIO_KBPS = 192;

/** The most a video of this length can take. Most take less. */
export function maxVideoBytes(
  spec: Pick<RenderSpec, 'quality' | 'fps'>,
  durationSeconds: number,
): number {
  // A little on top for the container.
  const kbps = (videoFormat(spec).maxKbps + AUDIO_KBPS) * 1.02;
  return Math.ceil((kbps * 1000 * durationSeconds) / 8);
}

/** A song that nobody has looked at yet. */
const USUAL_SECONDS = 4 * 60;
/** How much of the most the videos in docs/PLAN.md took: 63 to 65%. */
const USUAL_SHARE = 0.65;

/** About what a video will take, also before the length of its song is known. */
export function usualVideoBytes(
  spec: Pick<RenderSpec, 'quality' | 'fps'>,
  durationSeconds = USUAL_SECONDS,
): number {
  return Math.ceil(maxVideoBytes(spec, durationSeconds) * USUAL_SHARE);
}

/** How many presets a song of this length gets through. */
export function presetCount(durationSeconds: number, presetSeconds: number): number {
  return Math.max(1, Math.ceil(durationSeconds / presetSeconds));
}
