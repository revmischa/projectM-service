// Plays videos that are there in several qualities. The connection decides which one is shown.

/** How often a video may be broken in a way that starting its decoder again can help with. */
const REPAIRS = 2;

/** Browsers that can't switch between qualities themselves need this. Null in the others. */
const library = import('/vendor/hls.js').then(
  ({ default: Hls }) => (Hls.isSupported() ? Hls : null),
  () => null,
);

/** Fewer than it does by itself, which takes most of a minute before anyone hears about it. */
function retries({ default: policy }) {
  const errorRetry = { ...policy.errorRetry, maxNumRetry: 2, retryDelayMs: 1000 };
  return { default: { ...policy, errorRetry } };
}

/** Calls `onProblem` with whether the chosen video can't be played now. Playing it tries again. */
export async function createPlayer(video, onProblem) {
  const Hls = await library;
  let url = '';
  let failed = false;
  const report = (isProblem) => {
    failed = isProblem;
    onProblem(isProblem);
  };
  const play = () => video.play().catch(() => {});

  if (!Hls) {
    video.addEventListener('error', () => report(true));
    const load = (next, plays) => {
      url = next;
      report(false);
      video.src = url;
      if (plays) play();
    };
    video.addEventListener('play', () => failed && load(url, true));
    return load;
  }

  const { MANIFEST_PARSED, ERROR } = Hls.Events;
  const { fragLoadPolicy, manifestLoadPolicy, playlistLoadPolicy } = Hls.DefaultConfig;
  const hls = new Hls({
    // Nothing of a video is loaded before someone plays it.
    autoStartLoad: false,
    // The page may only run scripts from files, and a worker would start from text.
    enableWorker: false,
    // No more pixels than are shown, and fewer if the computer can't keep up.
    capLevelToPlayerSize: true,
    capLevelOnFPSDrop: true,
    fragLoadPolicy: retries(fragLoadPolicy),
    manifestLoadPolicy: retries(manifestLoadPolicy),
    playlistLoadPolicy: retries(playlistLoadPolicy),
  });
  hls.attachMedia(video);
  let isListed = false;
  let isStarted = false;
  let repairs = 0;
  const start = () => {
    if (!isListed || isStarted || video.paused) return;
    isStarted = true;
    hls.startLoad();
  };
  const load = (next, plays) => {
    url = next;
    [isListed, isStarted, repairs] = [false, false, 0];
    report(false);
    hls.loadSource(url);
    // Right away, since browsers only allow sound soon after a click.
    if (plays) play();
  };
  hls.on(MANIFEST_PARSED, () => {
    isListed = true;
    start();
  });
  hls.on(ERROR, (_, { fatal, type }) => {
    if (!fatal || failed) return;
    if (type === Hls.ErrorTypes.MEDIA_ERROR && repairs++ < REPAIRS) return hls.recoverMediaError();
    hls.stopLoad();
    video.pause();
    report(true);
  });
  video.addEventListener('play', () => (failed ? load(url, true) : start()));
  return load;
}
