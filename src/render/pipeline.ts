import type { RenderSpec, VideoFormat } from './spec.ts';

type Argv = [string, ...string[]];

/** Everything the plugin reads is 16-bit stereo at this rate. */
const SAMPLE_RATE = 44_100;
const KEYFRAME_SECONDS = 2;
/** There is a frame to look at for each of these while the video is made. */
export const FRAME_SECONDS = 2;

/** Decodes the first audio stream of whatever was uploaded to a plain WAV. */
export function normalizeArgv(input: string, output: string, maxSeconds: number): Argv {
  return [
    // Knows a few audio formats and nothing else, see the Dockerfile.
    'ffmpeg-audio',
    ...['-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-i', input],
    ...['-map', '0:a:0', '-map_metadata', '-1', '-t', String(maxSeconds)],
    ...['-ac', '2', '-ar', String(SAMPLE_RATE), '-c:a', 'pcm_s16le', '-f', 'wav', output],
  ];
}

export function probeArgv(file: string): Argv {
  const entries = 'format=duration:stream=codec_type,codec_name,width,height,nb_frames';
  return ['ffprobe', '-v', 'error', '-show_entries', entries, '-of', 'json', file];
}

/** Dumps every keyframe as a tiny grayscale image to look for black or frozen video. */
export const THUMBNAIL_BYTES = 64 * 36;
export function thumbnailArgv(file: string): Argv {
  return [
    'ffmpeg',
    ...['-nostdin', '-v', 'error', '-skip_frame', 'nokey', '-i', file],
    ...['-an', '-fps_mode', 'passthrough', '-vf', 'scale=64:36,format=gray', '-f', 'rawvideo', '-'],
  ];
}

/** One of the frames of `thumbnailArgv` in color, as a JPEG to show until someone plays the video. */
export function coverArgv(file: string, number: number): Argv {
  return [
    'ffmpeg',
    ...['-nostdin', '-v', 'error', '-skip_frame', 'nokey', '-i', file, '-an'],
    ...['-fps_mode', 'passthrough', '-vf', `select=eq(n\\,${number}),scale=960:540`],
    ...['-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '8', '-f', 'image2pipe', '-'],
  ];
}

export interface PipelineOptions {
  audio: string;
  presetDir: string;
  output: string;
  /** Gets the latest few frames as small pictures, numbered from 0. */
  frameDir: string;
  format: VideoFormat;
  /** Zero never switches. */
  presetSeconds: number;
  reaction: NonNullable<RenderSpec['reaction']>;
  transitionSeconds: number;
  gpu: boolean;
}

/**
 * What projectM hears instead of the song. Its "bass" goes up to 3.7 kHz and leaves out most of the
 * lowest notes, so a kick drum hardly shows. This raises the lows and lowers what else counts as
 * bass. How loud a song is makes no difference, as projectM compares it with itself. The video keeps
 * the sound of the upload.
 */
const PUNCH = [
  ...['audio/x-raw,format=F32LE', '!', 'equalizer-nbands', 'num-bands=3'],
  ...['band0::type=low-shelf', 'band0::freq=150', 'band0::bandwidth=100', 'band0::gain=12'],
  ...['band1::freq=800', 'band1::bandwidth=1200', 'band1::gain=-24'],
  ...['band2::freq=2600', 'band2::bandwidth=2400', 'band2::gain=-24'],
  // Room for the louder lows.
  ...['!', 'audioamplify', 'amplification=0.25', '!'],
];

/** By default it catches a segfault, and then waits for a debugger until our time is up. */
export const LAUNCH = ['gst-launch-1.0', '--no-fault', '-q'] as const;

export function renderArgv(options: PipelineOptions): Argv {
  const { width, height, fps, maxKbps } = options.format;
  // The encoder holds back seconds of video, so the audio needs room to wait.
  const unboundedQueue = 'queue max-size-buffers=0 max-size-bytes=0 max-size-time=0';
  const smallQueue = 'queue max-size-buffers=4 max-size-bytes=0 max-size-time=0';
  const softCut = Math.min(options.transitionSeconds, options.presetSeconds / 3);

  return [
    ...LAUNCH,
    ...`filesrc location=${options.audio} ! wavparse ! tee name=audio`.split(' '),
    ...`audio. ! ${unboundedQueue} ! audioconvert ! avenc_aac bitrate=192000 ! aacparse ! mux.`.split(
      ' ',
    ),
    ...`audio. ! ${unboundedQueue} ! audioconvert !`.split(' '),
    ...(options.reaction === 'strong' ? PUNCH : []),
    'projectm',
    `preset=${options.presetDir}`,
    'texture-dir=/opt/projectm/textures',
    'enable-playlist=true',
    'shuffle-presets=false',
    `preset-duration=${options.presetSeconds}`,
    `soft-cut-duration=${softCut}`,
    'mesh-size=64,36',
    ...`! video/x-raw,width=${width},height=${height},framerate=${fps}/1 ! tee name=video`.split(
      ' ',
    ),
    ...`video. ! videorate drop-only=true ! video/x-raw,framerate=1/${FRAME_SECONDS}`.split(' '),
    ...`! ${smallQueue} ! videoscale ! video/x-raw,width=480,height=270 ! videoconvert`.split(' '),
    ...`! jpegenc quality=80 ! multifilesink max-files=3 async=false`.split(' '),
    `location=${options.frameDir}/%05d.jpg`,
    // One thread, the default, can't keep up with the GPU in 4K.
    ...`video. ! ${smallQueue} ! videoconvert n-threads=4 !`.split(' '),
    ...encoder(maxKbps, fps, options.gpu),
    ...'! h264parse ! mp4mux name=mux faststart=true'.split(' '),
    // Holds the whole video until the end. The default is in /tmp, which is small.
    `faststart-file=${options.output}.partial`,
    ...['!', 'filesink'],
    `location=${options.output}`,
  ];
}

function encoder(maxKbps: number, fps: number, gpu: boolean): string[] {
  const gop = fps * KEYFRAME_SECONDS;
  // Constant quality with a ceiling: some presets are close to noise and would
  // otherwise run to hundreds of megabits.
  return gpu
    ? [
        ...['nvh264enc', 'preset=hq', 'rc-mode=vbr', 'const-quality=23', `gop-size=${gop}`],
        ...[`bitrate=${Math.round((maxKbps * 2) / 3)}`, `max-bitrate=${maxKbps}`],
        // Without these, dark and strongly colored areas turn into blocks.
        ...['spatial-aq=true', 'temporal-aq=true', 'rc-lookahead=20', 'bframes=2'],
        ...['!', 'video/x-h264,profile=high'],
      ]
    : [
        ...['x264enc', 'speed-preset=veryfast', 'pass=qual', 'quantizer=20'],
        ...[`key-int-max=${gop}`, `bitrate=${maxKbps}`, 'vbv-buf-capacity=2000'],
        ...['!', 'video/x-h264,profile=high'],
      ];
}
