import { describe, expect, it } from 'vitest';
import { FLASH_GRID, flashingShare } from '../../../src/render/flashing.ts';

type Color = [number, number, number];
const FPS = 24;
const { width, height } = FLASH_GRID;
const [black, white, red, green, blue]: [Color, Color, Color, Color, Color] = [
  [0, 0, 0],
  [255, 255, 255],
  [255, 0, 0],
  [0, 255, 0],
  [0, 0, 255],
];

/** A loop with one color for each frame, in the first so many rows. The rest is black. */
function loop(seconds: number, color: (frame: number) => Color, rows = height): Buffer {
  const frames = Array.from({ length: seconds * FPS }, (_, frame) => {
    const picture = Buffer.alloc(width * height * 3);
    return picture.fill(Buffer.from(color(frame)), 0, width * rows * 3);
  });
  return Buffer.concat(frames);
}
/** Six flashes a second. */
const strobe = (a: Color, b: Color) => (frame: number) => (frame % 4 < 2 ? a : b);

describe('flashingShare', () => {
  it.each([
    ['white and black', white, black],
    ['red and black', red, black],
    ['red and blue', red, blue],
    ['green and red', green, red],
    // About as bright as each other, so only the rule about red finds it.
    ['red and gray', red, [127, 127, 127] as Color],
  ])('finds flashes between %s', (_, a, b) => {
    expect(flashingShare(loop(3, strobe(a, b)), FPS)).toBe(1);
  });

  it('leaves alone what is steady, slow or weak', () => {
    expect(
      flashingShare(
        loop(3, () => red),
        FPS,
      ),
    ).toBe(0);
    expect(
      flashingShare(
        loop(3, (frame) => (frame % 24 < 12 ? white : black)),
        FPS,
      ),
    ).toBe(0);
    expect(flashingShare(loop(3, strobe([100, 100, 100], [110, 110, 110])), FPS)).toBe(0);
  });

  it('tells how much of the picture flashes', () => {
    expect(flashingShare(loop(3, strobe(white, black), height / 4), FPS)).toBe(0.25);
  });

  it('sees what only adds up where the loop starts again', () => {
    // Two flashes in the first third of a second and two in the last.
    const flash = strobe(white, black);
    const frames = loop(4, (frame) => (frame < 8 || frame >= 88 ? flash(frame) : black));
    expect(flashingShare(frames, FPS)).toBe(1);
  });
});
