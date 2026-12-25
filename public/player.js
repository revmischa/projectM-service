// Plays videos that are there in several qualities. The connection decides which one is shown.

/** How often a video may be broken in a way that starting its decoder again can help with. */
const REPAIRS = 2;

/** HEVC looks better, and has a list of its own. Up to 4K at 60 frames. */
const HEVC = 'video/mp4; codecs="hvc1.1.6.L153.B0"';
const listOf = (address, isHevc) => `${address}${isHevc ? '-hevc' : ''}.m3u8`;

/** Whether the computer keeps up with it too, at the size that most see. */
async function playsHevcWell() {
  if (!(window.ManagedMediaSource ?? window.MediaSource).isTypeSupported(HEVC)) return false;
  const size = { width: 1920, height: 1080, bitrate: 12_000_000, framerate: 60 };
  const video = { contentType: HEVC, ...size };
  const info = await navigator.mediaCapabilities?.decodingInfo({ type: 'media-source', video });
  return info?.smooth ?? true;
}

/** Fewer than it does by itself, which takes most of a minute before anyone hears about it. */
function retries({ default: policy }) {
  const errorRetry = { ...policy.errorRetry, maxNumRetry: 2, retryDelayMs: 1000 };
  return { default: { ...policy, errorRetry } };
}

/**
 * Returns a function that loads a video, given its address without the ending, and plays it.
 * Nothing is loaded before that. Calls `onProblem` if it can't be played, or can't go on.
 */
export async function createPlayer(video, onProblem) {
  // Some browsers can do all of this themselves.
  const Hls = await import('/vendor/hls.js').then(
    ({ default: library }) => (library.isSupported() ? library : null),
    () => null,
  );
  // Right after a click, since browsers only allow sound soon after one.
  const play = () => video.play().catch(() => {});
  if (!Hls) {
    let isHevc = video.canPlayType(HEVC) !== '';
    let address = '';
    const load = () => {
      video.src = listOf(address, isHevc);
      play();
    };
    video.addEventListener('error', () => {
      if (!address) return;
      if (!isHevc) return onProblem();
      const { currentTime } = video;
      isHevc = false;
      load();
      video.currentTime = currentTime;
    });
    return (next) => {
      address = next;
      load();
    };
  }

  const { fragLoadPolicy, manifestLoadPolicy, playlistLoadPolicy } = Hls.DefaultConfig;
  const config = {
    // The page may only run scripts from files, and a worker would start from text.
    enableWorker: false,
    // No more pixels than are shown, and fewer if the computer can't keep up.
    capLevelToPlayerSize: true,
    capLevelOnFPSDrop: true,
    fragLoadPolicy: retries(fragLoadPolicy),
    manifestLoadPolicy: retries(manifestLoadPolicy),
    playlistLoadPolicy: retries(playlistLoadPolicy),
  };
  // Some browsers say so and then can't, so it goes back to H.264 for good if it fails once.
  let isHevc = await playsHevcWell().catch(() => false);
  let hls;
  const load = (address, startPosition = -1) => {
    hls?.destroy();
    const current = new Hls({ ...config, startPosition });
    hls = current;
    let repairs = 0;
    current.on(Hls.Events.ERROR, (_, { fatal, type, response }) => {
      if (!fatal || hls !== current) return;
      const isLost = type === Hls.ErrorTypes.NETWORK_ERROR && response?.code !== 404;
      if (isHevc && !isLost) {
        isHevc = false;
        load(address, video.currentTime || -1);
        return;
      }
      if (type === Hls.ErrorTypes.MEDIA_ERROR && repairs++ < REPAIRS) {
        current.recoverMediaError();
        return;
      }
      current.destroy();
      hls = undefined;
      onProblem();
    });
    current.on(Hls.Events.MANIFEST_PARSED, () => {
      // Until it knows how large the player is, or it may start with 4K.
      if (current.autoLevelCapping === -1) current.autoLevelCapping = 0;
    });
    current.loadSource(listOf(address, isHevc));
    current.attachMedia(video);
    play();
  };
  return (address) => load(address);
}
