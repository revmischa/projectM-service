import { expect, it } from 'vitest';
import { bitrates, mainPlaylist } from '../../../src/render/streams.ts';

const playlist = (sizes: number[]) =>
  sizes.map((size, i) => `#EXTINF:4.000,\n#EXT-X-BYTERANGE:${size}@${i}\na.mp4\n`).join('');

it('reads the bitrates from a playlist', () => {
  expect(bitrates(playlist([1000, 3000, 2000]))).toEqual({ peak: 6000, average: 4000 });
  expect(() => bitrates('#EXTM3U')).toThrow('Not a playlist');
});

it('lists the streams of a sample, the smallest first', () => {
  const text = mainPlaylist('a', 'avc', [playlist([1000]), playlist([2000]), playlist([4000])]);
  expect(text.split('\n').filter((line) => !line.startsWith('#') && line)).toEqual([
    'a-720.m3u8',
    'a-1080.m3u8',
    'a-2160.m3u8',
  ]);
  expect(text).toContain('BANDWIDTH=8000,AVERAGE-BANDWIDTH=8000,RESOLUTION=3840x2160');
  const hevc = mainPlaylist('a', 'hevc', [playlist([1000]), playlist([1000]), playlist([1000])]);
  expect(hevc).toContain('CODECS="hvc1.1.6.L153.B0,mp4a.40.2"\na-hevc-2160.m3u8');
  expect(() => mainPlaylist('a', 'avc', [])).toThrow();
});
