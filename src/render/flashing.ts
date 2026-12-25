/** What `flashingShare` expects: pictures of this size, 3 bytes for each point. */
export const FLASH_GRID = { width: 64, height: 36 };
/** The largest `flashingShare` of a loop that plays on the website. */
export const MAX_FLASHING = 0.1;

const linear = Float64Array.from({ length: 256 }, (_, value) => {
  const part = value / 255;
  return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
});

/**
 * How much of the picture flashes more than three times in the worst second of a loop, from 0 to 1.
 * A flash is there and back again, by a tenth of the full brightness, or to and from a strong red.
 * That follows WCAG 2.3.1, which allows it in about a quarter of the middle of the view. This is a
 * rough check, not one that proves a loop is safe.
 */
export function flashingShare(frames: Buffer, fps: number): number {
  const cells = FLASH_GRID.width * FLASH_GRID.height;
  const once = Math.floor(frames.length / (cells * 3));
  // The start again at the end, since that is what comes after it.
  const count = once + Math.min(once, fps);
  const flashing = new Uint32Array(count);
  const light = new Float64Array(count);
  const red = new Float64Array(count);
  const isRed = new Uint8Array(count);
  for (let cell = 0; cell < cells; cell++) {
    for (let frame = 0; frame < count; frame++) {
      const at = ((frame % once) * cells + cell) * 3;
      const [r = 0, g = 0, b = 0] = [0, 1, 2].map((i) => linear[frames[at + i] ?? 0]);
      light[frame] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      red[frame] = Math.max(0, r - g - b);
      isRed[frame] = r > 0 && r / (r + g + b) >= 0.8 ? 1 : 0;
    }
    const byLight = turns(light, 0.1, (a, b) => Math.min(light[a] ?? 0, light[b] ?? 0) < 0.8);
    const byRed = turns(red, 20 / 320, (a, b) => isRed[a] === 1 || isRed[b] === 1);
    for (let start = 0; start + fps <= count; start++) {
      const inSecond = (all: Uint8Array) => {
        let sum = 0;
        for (let frame = start; frame < start + fps; frame++) sum += all[frame] ?? 0;
        return sum;
      };
      if (inSecond(byLight) > 6 || inSecond(byRed) > 6)
        flashing[start] = (flashing[start] ?? 0) + 1;
    }
  }
  return Math.max(0, ...flashing) / cells;
}

/** The frames at which a value has gone up or down by enough, after it went the other way. */
function turns(values: Float64Array, enough: number, counts: (a: number, b: number) => boolean) {
  const found = new Uint8Array(values.length);
  let extreme = 0;
  let rising = 0;
  for (let frame = 1; frame < values.length; frame++) {
    const change = (values[frame] ?? 0) - (values[extreme] ?? 0);
    if (Math.sign(change) === rising) extreme = frame;
    else if (Math.abs(change) >= enough && counts(extreme, frame)) {
      found[frame] = 1;
      rising = Math.sign(change);
      extreme = frame;
    }
  }
  return found;
}
