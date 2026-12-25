import { expect, it } from 'vitest';
import { bitrates, mainPlaylist, STREAMS } from '../../../src/render/streams.ts';

const playlist = (sizes: number[]) =>
  sizes.map((size, i) => `#EXTINF:4.000,\n#EXT-X-BYTERANGE:${size}@${i}\na.mp4\n`).join('');

it('reads the bitrates from a playlist', () => {
  expect(bitrates(playlist([1000, 3000, 2000]))).toEqual({ peak: 6000, average: 4000 });
  expect(() => bitrates('#EXTM3U')).toThrow('Not a playlist');
});

it('lists the streams of a sample, the best first', () => {
  const text = mainPlaylist('a', [playlist([4000]), playlist([2000]), playlist([1000])]);
  expect(text.split('\n').filter((line) => !line.startsWith('#') && line)).toEqual([
    'a-2160.m3u8',
    'a-1080.m3u8',
    'a-720.m3u8',
  ]);
  expect(text).toContain('BANDWIDTH=8000,AVERAGE-BANDWIDTH=8000,RESOLUTION=3840x2160');
  expect(() => mainPlaylist('a', [])).toThrow();
  expect(STREAMS.map(({ mbit }) => mbit)).toEqual(
    [...STREAMS].map((s) => s.mbit).sort((a, b) => b - a),
  );
});
