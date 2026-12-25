/**
 * Players pick one by the connection and by how large the video is shown. HEVC looks much better at the same size:
 * visuals change every pixel in every frame, which H.264 turns into blocks. Not every browser plays it.
 */
export const STREAMS = [
  // Some players start with the first one.
  {
    height: 720,
    width: 1280,
    fps: 30,
    mbit: 5,
    avc: ['3.1', 'avc1.64001f'],
    hevc: ['3.1', 'hvc1.1.6.L93.B0'],
  },
  {
    height: 1080,
    width: 1920,
    fps: 60,
    mbit: 12,
    avc: ['4.2', 'avc1.64002a'],
    hevc: ['4.1', 'hvc1.1.6.L123.B0'],
  },
  {
    height: 2160,
    width: 3840,
    fps: 60,
    mbit: 40,
    avc: ['5.2', 'avc1.640034'],
    hevc: ['5.1', 'hvc1.1.6.L153.B0'],
  },
] as const;
export type Stream = (typeof STREAMS)[number];

/** Each has a list of its own, since players can't switch between them. */
export const CODECS = ['avc', 'hevc'] as const;
export type Codec = (typeof CODECS)[number];

const SEGMENT_SECONDS = 4;
export const listName = (id: string, codec: Codec) => (codec === 'avc' ? id : `${id}-hevc`);
export const streamName = (id: string, codec: Codec, { height }: Stream) =>
  `${listName(id, codec)}-${height}`;

interface StreamJob {
  folder: string;
  id: string;
  codec: Codec;
  stream: Stream;
  /** Much faster, and a little worse at the same size. */
  gpu?: boolean;
}

/**
 * For ffmpeg, after its input, to make one of them in a folder: a playlist, and a single file with all
 * segments. Several can follow each other, and then the input is only read once.
 */
export function streamArgs({ folder, id, codec, stream, gpu = false }: StreamJob): string[] {
  const { width, height, fps } = stream;
  const file = `${folder}/${streamName(id, codec, stream)}`;
  return [
    ...['-map', '0:v:0', '-map', '0:a:0', '-map_metadata', '-1'],
    ...['-vf', `scale=${width}:${height}:flags=lanczos,fps=${fps},format=yuv420p`],
    ...(gpu ? gpuEncoder(codec, stream) : cpuEncoder(codec, stream)),
    // Segments have to start at the same moments in all of them.
    ...['-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SECONDS})`],
    ...['-c:a', 'aac', '-b:a', '192k', '-ar', '48000'],
    ...['-f', 'hls', '-hls_time', String(SEGMENT_SECONDS), '-hls_playlist_type', 'vod'],
    ...['-hls_segment_type', 'fmp4', '-hls_flags', 'single_file'],
    ...['-hls_segment_filename', `${file}.mp4`, `${file}.m3u8`],
  ];
}

/** HEVC allows no more than one second at the highest rate for 4K. */
const limits = (codec: Codec, { mbit }: Stream) => [
  ...['-maxrate', `${mbit}M`, '-bufsize', `${codec === 'avc' ? 2 * mbit : mbit}M`],
];

function cpuEncoder(codec: Codec, stream: Stream): string[] {
  const [level] = stream[codec];
  return codec === 'avc'
    ? [
        ...['-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-sc_threshold', '0'],
        ...['-profile:v', 'high', '-level', level, ...limits(codec, stream)],
      ]
    : [
        ...[
          '-c:v',
          'libx265',
          '-preset',
          'fast',
          '-crf',
          '24',
          '-tag:v',
          'hvc1',
          ...limits(codec, stream),
        ],
        ...['-x265-params', `level-idc=${level}:high-tier=0:scenecut=0:open-gop=0:log-level=error`],
      ];
}

function gpuEncoder(codec: Codec, stream: Stream): string[] {
  const [level] = stream[codec];
  return [
    ...['-c:v', codec === 'avc' ? 'h264_nvenc' : 'hevc_nvenc', '-preset', 'p6', '-tune', 'hq'],
    ...['-rc', 'vbr', '-cq', '26', '-b:v', `${stream.mbit * 0.7}M`, ...limits(codec, stream)],
    ...['-spatial-aq', '1', '-temporal-aq', '1', '-rc-lookahead', '32'],
    ...['-g', String(stream.fps * SEGMENT_SECONDS), '-forced-idr', '1', '-no-scenecut', '1'],
    ...['-profile:v', codec === 'avc' ? 'high' : 'main', '-level', level],
    ...(codec === 'avc' ? [] : ['-tier', 'main', '-tag:v', 'hvc1']),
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
export function mainPlaylist(id: string, codec: Codec, playlists: string[]): string {
  const entries = STREAMS.flatMap((stream, i) => {
    const { peak, average } = bitrates(playlists[i] ?? '');
    const { width, height, fps } = stream;
    return [
      `#EXT-X-STREAM-INF:BANDWIDTH=${peak},AVERAGE-BANDWIDTH=${average},` +
        `RESOLUTION=${width}x${height},FRAME-RATE=${fps},CODECS="${stream[codec][1]},mp4a.40.2"`,
      `${streamName(id, codec, stream)}.m3u8`,
    ];
  });
  return `${['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS', ...entries].join('\n')}\n`;
}
