import { z } from 'zod';
import { THUMBNAIL_BYTES } from './pipeline.ts';
import type { VideoFormat } from './spec.ts';

const probeSchema = z.object({
  format: z.object({ duration: z.coerce.number().optional() }),
  streams: z.array(
    z.object({
      codec_type: z.string(),
      codec_name: z.string().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      nb_frames: z.coerce.number().optional(),
    }),
  ),
});
export type Probe = z.infer<typeof probeSchema>;

export function parseProbe(json: string): Probe {
  return probeSchema.parse(JSON.parse(json));
}

/** What is wrong with a finished file, or an empty list. */
export function checkStreams(
  probe: Probe,
  expected: { format: VideoFormat; durationSeconds: number },
): string[] {
  const video = probe.streams.find((s) => s.codec_type === 'video');
  const audio = probe.streams.find((s) => s.codec_type === 'audio');
  if (!video) return ['no video stream'];

  const problems: string[] = [];
  if (!audio) problems.push('no audio stream');
  const { width, height, fps } = expected.format;
  if (video.width !== width || video.height !== height) {
    problems.push(`size is ${video.width}x${video.height}, not ${width}x${height}`);
  }
  const frames = Math.ceil(expected.durationSeconds * fps);
  if (Math.abs((video.nb_frames ?? 0) - frames) > 2) {
    problems.push(`${video.nb_frames ?? 0} frames, expected ${frames}`);
  }
  const duration = probe.format.duration ?? 0;
  if (Math.abs(duration - expected.durationSeconds) > 0.25) {
    problems.push(`${duration} seconds long, expected ${expected.durationSeconds}`);
  }
  return problems;
}

const BLACK_LEVEL = 3;
const WHITE_LEVEL = 240;
const FROZEN_DIFFERENCE = 0.5;
const MOSTLY = 0.8;
const MIN_THUMBNAILS = 4;

/**
 * Looks for video that is mostly black, mostly white or doesn't move. Presets can cause this
 * on their own, so it is worth another try with different ones.
 */
export function checkPicture(thumbnails: Buffer): string[] {
  const frames = split(thumbnails);
  if (frames.length === 0) return ['no decodable frames'];
  // Every video fades in from black, so a few seconds are too short to judge.
  if (frames.length < MIN_THUMBNAILS) return [];

  const levels = frames.map((frame) => mean(frame, (value) => value));
  const share = (test: (level: number) => boolean) => levels.filter(test).length / levels.length;
  if (share((level) => level < BLACK_LEVEL) >= MOSTLY) return ['mostly black'];
  if (share((level) => level > WHITE_LEVEL) >= MOSTLY) return ['mostly white'];

  let still = 0;
  for (const [i, frame] of frames.entries()) {
    const previous = frames[i - 1];
    if (previous && mean(frame, (v, at) => Math.abs(v - (previous[at] ?? 0))) < FROZEN_DIFFERENCE) {
      still++;
    }
  }
  return still / (frames.length - 1) >= MOSTLY ? ['mostly frozen'] : [];
}

/**
 * The number of the frame that says most about the video: the one with the boldest shapes. The first one
 * is black. Fine noise is gray at this size, so it doesn't count.
 */
export function boldestFrame(thumbnails: Buffer): number {
  const contrasts = split(thumbnails).map((frame) => {
    const level = mean(frame, (value) => value);
    return mean(frame, (value) => (value - level) ** 2);
  });
  return Math.max(0, contrasts.indexOf(Math.max(...contrasts)));
}

function split(thumbnails: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  for (let at = 0; at + THUMBNAIL_BYTES <= thumbnails.length; at += THUMBNAIL_BYTES) {
    frames.push(thumbnails.subarray(at, at + THUMBNAIL_BYTES));
  }
  return frames;
}

function mean(frame: Buffer, value: (byte: number, at: number) => number): number {
  let sum = 0;
  for (const [at, byte] of frame.entries()) sum += value(byte, at);
  return sum / frame.length;
}
