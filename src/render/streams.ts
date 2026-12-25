/** What a sample is offered in. Players pick one by the connection and by how large the video is shown. */
export const STREAMS = [
  // Some players start with the first one.
  { height: 720, width: 1280, fps: 30, codec: 'avc1.64001f', level: '3.1', mbit: 5 },
  { height: 1080, width: 1920, fps: 60, codec: 'avc1.64002a', level: '4.2', mbit: 12 },
  { height: 2160, width: 3840, fps: 60, codec: 'avc1.640034', level: '5.2', mbit: 40 },
] as const;
export type Stream = (typeof STREAMS)[number];

const SEGMENT_SECONDS = 4;
export const streamName = (id: string, { height }: Stream) => `${id}-${height}`;

/** For ffmpeg, to make one of them in a folder: a playlist, and a single file with all segments. */
export function streamArgs(input: string, folder: string, id: string, stream: Stream): string[] {
  const { width, height, fps, level, mbit } = stream;
  const file = `${folder}/${streamName(id, stream)}`;
  return [
    ...['-i', input, '-map', '0:v:0', '-map', '0:a:0', '-map_metadata', '-1'],
    ...['-vf', `scale=${width}:${height}:flags=lanczos,fps=${fps},format=yuv420p`],
    // Visuals can change every pixel in every frame, and turn into blocks at the usual rates.
    ...[
      '-c:v',
      'libx264',
      '-preset',
      'medium',
      '-crf',
      '23',
      '-profile:v',
      'high',
      '-level',
      level,
    ],
    ...['-maxrate', `${mbit}M`, '-bufsize', `${mbit * 2}M`],
    // Segments have to start at the same moments in all of them.
    ...['-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SECONDS})`, '-sc_threshold', '0'],
    ...['-c:a', 'aac', '-b:a', '192k', '-ar', '48000'],
    ...['-f', 'hls', '-hls_time', String(SEGMENT_SECONDS), '-hls_playlist_type', 'vod'],
    ...['-hls_segment_type', 'fmp4', '-hls_flags', 'single_file'],
    ...['-hls_segment_filename', `${file}.mp4`, `${file}.m3u8`],
  ];
}

/** The most and the average bits per second in a playlist whose segments are parts of one file. */
export function bitrates(playlist: string): { peak: number; average: number } {
  const seconds = [...playlist.matchAll(/^#EXTINF:([\d.]+)/gm)].map(([, value]) => Number(value));
  const bytes = [...playlist.matchAll(/^#EXT-X-BYTERANGE:(\d+)/gm)].map(([, value]) =>
    Number(value),
  );
  if (seconds.length === 0 || seconds.length !== bytes.length) throw new Error('Not a playlist');
  const sum = (all: number[]) => all.reduce((a, b) => a + b, 0);
  const each = bytes.map((size, i) => (size * 8) / (seconds[i] || 1));
  return {
    // The last one can be very short, which says little.
    peak: Math.ceil(Math.max(...(each.length > 1 ? each.slice(0, -1) : each))),
    average: Math.ceil((sum(bytes) * 8) / sum(seconds)),
  };
}

/** Lists the streams of a sample, given their playlists in the same order. */
export function mainPlaylist(id: string, playlists: string[]): string {
  const entries = STREAMS.flatMap((stream, i) => {
    const { peak, average } = bitrates(playlists[i] ?? '');
    const { width, height, fps, codec } = stream;
    return [
      `#EXT-X-STREAM-INF:BANDWIDTH=${peak},AVERAGE-BANDWIDTH=${average},` +
        `RESOLUTION=${width}x${height},FRAME-RATE=${fps},CODECS="${codec},mp4a.40.2"`,
      `${streamName(id, stream)}.m3u8`,
    ];
  });
  return `${['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS', ...entries].join('\n')}\n`;
}
