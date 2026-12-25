import { describe, expect, it } from 'vitest';
import { THUMBNAIL_BYTES } from '../../../src/render/pipeline.ts';
import {
  boldestFrame,
  checkPicture,
  checkStreams,
  type Probe,
} from '../../../src/render/verify.ts';

const format = { width: 1280, height: 720, fps: 30, maxKbps: 8000 };
const expected = { format, durationSeconds: 10 };
const video = { codec_type: 'video', width: 1280, height: 720, nb_frames: 300 };
const audio = { codec_type: 'audio' };
const probe = (streams: Probe['streams'], duration = 10): Probe => ({
  streams,
  format: { duration },
});

describe('checkStreams', () => {
  it('passes a good file', () => {
    expect(checkStreams(probe([video, audio]), expected)).toEqual([]);
  });

  it.each([
    ['no video stream', probe([audio])],
    ['no audio stream', probe([video])],
    ['size is 640x360', probe([{ ...video, width: 640, height: 360 }, audio])],
    ['250 frames, expected 300', probe([{ ...video, nb_frames: 250 }, audio])],
    ['8 seconds long', probe([video, audio], 8)],
  ])('reports %s', (problem, input) => {
    expect(checkStreams(input, expected)).toEqual([expect.stringContaining(problem)]);
  });
});

describe('boldestFrame', () => {
  const draw = (value: (at: number) => number) =>
    Buffer.from(Array.from({ length: THUMBNAIL_BYTES }, (_, at) => value(at)));

  it('takes shapes over what is black, plain or close to noise', () => {
    const frames = [
      draw(() => 0),
      draw(() => 255),
      draw((at) => 120 + (at % 7)),
      draw((at) => (at % 64 < 20 ? 230 : 15)),
      draw(() => 90),
    ];
    expect(boldestFrame(Buffer.concat(frames))).toBe(3);
    expect(boldestFrame(Buffer.alloc(0))).toBe(0);
  });
});

describe('checkPicture', () => {
  const frames = (...levels: number[]) =>
    Buffer.concat(levels.map((level) => Buffer.alloc(THUMBNAIL_BYTES, level)));

  it('passes a moving picture', () => {
    expect(checkPicture(frames(0, 50, 90, 60, 120))).toEqual([]);
  });

  it('allows a dark stretch', () => {
    expect(checkPicture(frames(0, 0, 0, 60, 90))).toEqual([]);
  });

  it.each([
    ['mostly black', frames(0, 1, 0, 1, 0, 80)],
    ['mostly white', frames(0, 255, 250, 255, 250, 255)],
    ['mostly frozen', frames(0, 80, 80, 80, 80, 80)],
    ['no decodable frames', frames()],
  ])('reports %s', (problem, thumbnails) => {
    expect(checkPicture(thumbnails)).toEqual([problem]);
  });

  it("doesn't judge a clip that is too short", () => {
    expect(checkPicture(frames(0, 0))).toEqual([]);
  });
});
