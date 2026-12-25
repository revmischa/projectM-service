// What is behind the page: the source code of a preset, with the picture it draws showing through
// the letters. Normally a short loop, but a video that plays on the page takes over.

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const loop = $('stage-loop');
/** The same picture without letters, at the top of the page. */
const example = $('example');
const loops = [loop, example];
const canvas = $('stage-video');
const code = $('stage-code');

const EACH_MS = 30_000;
/** An open page goes through this many by itself, then repeats them. Each takes a few megabytes. */
const BY_ITSELF = 12;
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

let backdrops = [];
let current = 0;
let furthest = 0;
let paused = calm;
let following = null;
let source = '';

/** Leaves only the equations and shaders of a preset, or its settings if it has none. */
export function equations(milk) {
  const lines = milk.split(/\r?\n/);
  const pick = (pattern) =>
    lines
      .map((line) => pattern.exec(line)?.[1].replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join(' ');
  const program = pick(/^(?:per_\w+?|warp|comp|(?:wave|shape)_\d+_\w+?)_?\d+=`?(.*)$/);
  return program.length > 300 ? program : pick(/^(\w+=.*)$/);
}

/** Repeats the code until it covers the window. */
function fill() {
  if (!source) return;
  const { fontSize, lineHeight } = getComputedStyle(code);
  // No letter is narrower than half its height, so this is always enough.
  const letters =
    (innerWidth / (Number.parseFloat(fontSize) / 2)) *
    (innerHeight / Number.parseFloat(lineHeight) + 2);
  code.textContent = `${source} `.repeat(Math.ceil(letters / source.length));
}

let loads = 0;
async function write(name, url) {
  $('stage-name').textContent = name;
  const load = ++loads;
  const response = await fetch(url).catch(() => null);
  // A slower answer for an earlier preset must not replace this one.
  if (!response?.ok || load !== loads) return;
  source = equations(await response.text());
  fill();
}

function drawControls() {
  $('stage-pause').textContent = paused ? 'Play' : 'Pause';
  $('stage-next').hidden = following !== null;
}

/** Where the loops are that have arrived. Both videos show the same one, and it is loaded once. */
const arrived = new Map();
async function load(id) {
  if (!arrived.has(id)) {
    const response = await fetch(`/backdrop/${id}.mp4`);
    if (!response.ok) throw new Error(`No loop: ${response.status}`);
    const url = URL.createObjectURL(await response.blob());
    if (arrived.has(id)) URL.revokeObjectURL(url);
    else arrived.set(id, url);
  }
  const url = arrived.get(id);
  // The one that was shown last goes to the end, so the first is the one to forget.
  arrived.delete(id);
  arrived.set(id, url);
  if (arrived.size > BY_ITSELF + 2) {
    const [oldest, old] = arrived.entries().next().value;
    arrived.delete(oldest);
    URL.revokeObjectURL(old);
  }
  return url;
}

let wanted = 0;
/** What is there stays until the next picture has arrived, or for good if it doesn't. */
async function showLoop() {
  const { id, name } = backdrops[current];
  const turn = ++wanted;
  const picture = new Image();
  picture.src = `/backdrop/${id}.jpg`;
  const loaded = await picture.decode().then(
    () => true,
    () => false,
  );
  if (!loaded || turn !== wanted || following) return;
  const show = (url) => {
    for (const video of loops) {
      video.poster = picture.src;
      if (url) video.src = url;
      else if (video.hasAttribute('src')) {
        video.removeAttribute('src');
        video.load();
      }
    }
    $('example-name').textContent = name;
  };
  // Someone who doesn't want movement doesn't download it either. Others see the picture first.
  const waits = paused || !loop.hasAttribute('src');
  if (waits) {
    show(null);
    write(name, `/backdrop/${id}.milk`);
    if (paused) return;
  }
  const url = await load(id).catch(() => null);
  if (turn !== wanted || following) return;
  show(url);
  if (!waits) write(name, `/backdrop/${id}.milk`);
  if (!paused) play();
}

function play() {
  for (const video of loops) video.play().catch(() => {});
}

function pause() {
  for (const video of loops) video.pause();
}

function next(among = backdrops.length) {
  current = (current + 1) % among;
  furthest = Math.max(furthest, current);
  showLoop();
}

function stopFollowing() {
  if (!following) return;
  following = null;
  canvas.hidden = true;
  drawControls();
  showLoop();
}

/** Puts a playing video behind the page, written in the code of the preset it is showing. */
export function follow(video, presets) {
  video.addEventListener('play', () => {
    if (paused || following === video) return;
    following = video;
    pause();
    drawControls();
    const context = canvas.getContext('2d');
    let shown;
    const draw = () => {
      if (following !== video) return;
      if (!video.isConnected) return stopFollowing();
      const preset = presets.findLast(({ startSeconds }) => startSeconds <= video.currentTime);
      if (preset && preset !== shown) {
        shown = preset;
        write(preset.name ?? 'Removed preset', `/v1/presets/${preset.id}/source.milk`);
      }
      if (video.videoWidth > 0) {
        canvas.hidden = false;
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
      }
      requestAnimationFrame(draw);
    };
    draw();
  });
  video.addEventListener('ended', () => following === video && stopFollowing());
}

/** Shows the whole picture, without letters. */
export const reveal = (on) => stage.classList.toggle('revealed', on);

$('stage-pause').onclick = () => {
  paused = !paused;
  if (paused) pause();
  if (paused && following) stopFollowing();
  else if (!paused && loop.hasAttribute('src')) play();
  else if (!paused && !following) showLoop();
  drawControls();
};
$('stage-next').onclick = () => next();
addEventListener('resize', fill);
addEventListener('pointermove', ({ clientX, clientY, pointerType }) => {
  if (pointerType !== 'mouse') return;
  stage.style.setProperty('--x', `${clientX}px`);
  stage.style.setProperty('--y', `${clientY}px`);
});
setInterval(() => {
  if (paused || following || document.hidden || backdrops.length === 0) return;
  next(Math.min(backdrops.length, Math.max(BY_ITSELF, furthest + 1)));
}, EACH_MS);

drawControls();
backdrops = await fetch('/backdrop/index.json').then((response) => response.json());
// Another order each time, or most people would only ever see the first few.
for (let i = backdrops.length - 1; i > 0; i--) {
  const other = Math.floor(Math.random() * (i + 1));
  [backdrops[i], backdrops[other]] = [backdrops[other], backdrops[i]];
}
showLoop();
