import { notify, notifyButton, showProgress } from './progress.js';
import { follow, reveal } from './stage.js';

const $ = (id) => document.getElementById(id);
/** Not with `<html data-soon>`. Then there is no API yet, and the page only shows samples. */
const isOpen = !('soon' in document.documentElement.dataset);
const PAGE = 60;
const FIRST_POLL_MS = 1500;
/** For a video that only waits. There can be several, and the firewall counts what each asks. */
const QUEUED_POLL_MS = 5000;
const AFTER_ERROR_MS = 7500;

/** Builds an element. Text goes in as text, so preset names can't inject markup. */
function el(tag, props = {}, ...children) {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children);
  return element;
}

/** In the dialog if that is open, since the page is behind it then. */
function show(message) {
  const open = $('account-dialog').open;
  for (const [id, text] of [
    ['message', open ? '' : message],
    ['dialog-message', open ? message : ''],
  ]) {
    $(id).hidden = !text;
    $(id).textContent = text;
  }
}

// What this browser remembers. It may not let us, and then the names of songs are gone.

function read(name) {
  try {
    return localStorage.getItem(name);
  } catch {
    return null;
  }
}

function write(name, value) {
  try {
    if (value) localStorage.setItem(name, value);
    else localStorage.removeItem(name);
  } catch {}
}

let songNames = {};
/** Read again before each change, since other tabs change it too. */
function recallSongs() {
  songNames = { ...songNames, ...JSON.parse(read('songs') ?? '{}') };
}
recallSongs();

/** The last file that was uploaded, so that it doesn't have to be sent twice. */
let uploaded = null;

/** One tab at a time, in browsers that can do that. */
async function exclusively(work) {
  let started = false;
  try {
    return await navigator.locks.request('account', () => {
      started = true;
      return work();
    });
  } catch (error) {
    if (started) throw error;
    return work();
  }
}

// API

async function call(method, path, body, headers = {}, signal = undefined) {
  let response;
  let answer;
  try {
    response = await fetch(path, {
      ...{ method, signal },
      headers: {
        ...headers,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status === 204) return null;
    answer = await response.json();
  } catch {
    if (response && !response.ok) throw new Error(withoutAnswer(response));
    throw new Error('We got no answer. Check your connection, then try again');
  }
  if (response.ok) return answer;
  if (!answer?.error?.message) throw new Error(withoutAnswer(response));
  const { code, message } = answer.error;
  // It shows the one that is open now, before anyone tries again.
  if (code === 'other_account') begin().catch(() => {});
  if (code === 'unauthorized') {
    begin().catch(() => {});
    throw Object.assign(new Error('You are signed out. Sign in again'), { code, refused: true });
  }
  throw Object.assign(new Error(message), { code, refused: response.status < 500 });
}

/** The service is on again soon after midnight in UTC. */
function reopens() {
  const at = new Date();
  if (at.getUTCHours() > 0 || at.getUTCMinutes() >= 10) at.setUTCDate(at.getUTCDate() + 1);
  at.setUTCHours(0, 10);
  return at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** What stands in front of the service answers by itself, such as when that is off or has crashed. */
function withoutAnswer({ status, headers }) {
  if (headers.get('lambda-web-error-type') === 'Platform.EndpointDisabled') {
    return `So many people were here today that we are taking a break. Try again after ${reopens()}`;
  }
  return status < 500
    ? "We can't take that right now. Try again in a few minutes"
    : 'Something went wrong on our side. Try again in a few minutes';
}

/** Prices, limits and what a new account gets. The numbers on the page come from here. */
let offer;
let account = { credits: 0, freeRendersLeft: 0 };
/** Who is here. A cookie that this script can't read says so to the service. */
let session = {
  ...{ account: null, signIns: [], hasKey: false, google: false },
  keysOpenAccounts: false,
};
/** Whether there is a way back into the account when the cookie is gone. */
const isSaved = () => session.signIns.length > 0;

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
/** Undefined if it isn't on offer. */
const kindOf = (quality, fps = 30) =>
  offer.prices.find((price) => price.quality === quality && price.fps === fps);
const costOf = (quality, fps) => kindOf(quality, fps)?.credits;
const canPay = (credits) => credits <= account.credits;

/** While a tab holds the lock, the others wait. An answer that never comes must not hold it forever. */
const withinLock = (method, path, body, headers) =>
  call(method, path, body, headers, AbortSignal.timeout(15_000));

let signingUp = null;
/** Only once it is needed: the number of new accounts from one address is limited. */
function needAccount() {
  if (session.account) return Promise.resolve();
  signingUp ??= exclusively(async () => {
    // Does nothing if another tab has made one.
    await withinLock('POST', '/v1/session');
    session = await withinLock('GET', '/v1/session');
    if (!session.account) {
      throw new Error('This browser blocks cookies. Without one, we can not give you your video');
    }
    tabs.postMessage('changed');
  }).finally(() => {
    signingUp = null;
  });
  return signingUp;
}

async function showAccount() {
  const now = await call('GET', '/v1/session');
  if (!offer || !now.account) offer = await call('GET', '/v1/offer');
  session = now;
  account = now.account ?? offer.newAccount;
  drawSession();
  const { credits, creditsOwed, freeRendersLeft } = account;
  const buy = el('button', { type: 'button', className: 'quiet', textContent: 'Buy credits' });
  buy.onclick = () => run(buy, buyCredits);
  $('account').replaceChildren(
    `Free videos left today: ${freeRendersLeft}. `,
    // Nobody needs to hear about credits they don't have and can't get.
    ...(credits || creditsOwed || offer.creditsForSale ? [`Credits: ${credits}`] : []),
    `${creditsOwed ? `, owed: ${creditsOwed}` : ''} `,
    ...(offer.creditsForSale ? [buy] : []),
  );
  drawPrices();
}

function maxMinutes() {
  const { free, paid } = offer.maxSeconds;
  const more = offer.creditsForSale || account.credits > 0 ? `, or ${paid / 60} with credits` : '';
  return `${free / 60} minutes${more}`;
}

/** During an upload, the button shows how far it is. */
let sending = false;

/** The price of what can't be ordered anymore. */
const GONE = Number.POSITIVE_INFINITY;

/** Shown only to those who have or can buy the credits for it. */
function priced(element, credits) {
  element.dataset.credits = credits;
  element.hidden = credits === GONE || (!offer.creditsForSale && !canPay(credits));
  return element;
}

/** Says what everything costs, and takes away what this account has no way to pay for. */
function drawPrices() {
  if (!offer) return;
  const { creditsForSale, maxUploadBytes, freeRendersPerDay } = offer;
  $('limits').textContent =
    `Up to ${maxMinutes()}, and ${maxUploadBytes / 1024 / 1024} MB. ` +
    `${freeRendersPerDay} free videos a day.`;
  const smooth = document.querySelector('[name="fps"][value="60"]');
  const cheapest = costOf('720p', 60);
  smooth.nextElementSibling.textContent = price(cheapest) && `, from ${plural(cheapest, 'credit')}`;
  smooth.disabled = !creditsForSale && !canPay(cheapest);
  if (smooth.disabled) document.querySelector('[name="fps"]').checked = true;
  const fps = Number(checked('fps')[0]);
  const locked = [];
  for (const input of document.querySelectorAll('[name="quality"]')) {
    const cost = costOf(input.value, fps);
    const isSlower = cost === undefined && costOf(input.value, 30) !== undefined;
    input.parentElement.hidden = cost === undefined && !isSlower;
    if (cost === undefined) {
      input.disabled = true;
      input.nextElementSibling.textContent = ', only at 30 frames per second';
      if (input.checked) document.querySelector('[name="quality"]').checked = true;
      continue;
    }
    input.nextElementSibling.textContent = price(cost) || ', free';
    input.disabled = !creditsForSale && !canPay(cost);
    if (!input.disabled) continue;
    locked.push(input.parentElement.textContent.trim().split(',')[0]);
    if (input.checked) document.querySelector('[name="quality"]').checked = true;
  }
  for (const element of document.querySelectorAll('[data-credits]')) {
    priced(element, Number(element.dataset.credits));
  }
  const cost = costOf(checked('quality')[0], fps);
  if (!sending) $('submit').textContent = `Make the video${price(cost)}`;
  const hint =
    locked.length > 0
      ? `${locked.join(' and ')} ${locked.length > 1 ? 'cost' : 'costs'} more credits than you have, and they are not for sale yet`
      : canPay(cost)
        ? ''
        : tooFew(cost);
  const { quality, maxSeconds, keptDays } = kindOf(checked('quality')[0], fps);
  // Only what is different from what it says above the form.
  const isShorter = maxSeconds < offer.maxSeconds.free;
  $('kind-hint').textContent = isShorter
    ? `In ${nameOf(quality)}, a song can have up to ${maxSeconds / 60} minutes. Save the video within ${plural(keptDays, 'day')}, it is deleted after that`
    : '';
  $('kind-hint').hidden = !isShorter;
  $('quality-hint').textContent = hint;
  $('quality-hint').hidden = !hint;
}

const nameOf = (quality) => (quality === '4k' ? '4K' : quality);

const tooFew = (cost) =>
  `This costs ${plural(cost, 'credit')} and you have ${account.credits}. ${
    offer.creditsForSale ? 'Buy some first, at the top of the page' : 'They are not for sale yet'
  }`;

/** Before anything is sent: the service would only say so after the upload. */
async function checkBudget(cost) {
  await showAccount();
  // What got no answer may have been paid for already.
  if (unanswered.size > 0) return;
  if (!canPay(cost)) throw new Error(tooFew(cost));
  if (cost === 0 && account.freeRendersLeft === 0) {
    const { freeRendersPerDay } = offer;
    throw new Error(`You get ${freeRendersPerDay} free videos a day. Try again tomorrow`);
  }
}

/** Credits that were paid for shouldn't be gone with the cookies of a browser. */
async function buyCredits() {
  await showAccount();
  if (!isSaved()) return openDialog('buy');
  await checkout();
}

async function checkout() {
  await needAccount();
  const { url } = await call('POST', '/v1/checkout');
  location.href = url;
}

function showProblem({ message }) {
  show(message);
  if (!$('account-dialog').open) $('message').scrollIntoView({ block: 'nearest' });
}

/** Runs a button's action once at a time and shows what went wrong. */
async function run(button, action) {
  show('');
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    showProblem(error);
  } finally {
    button.disabled = false;
  }
}

// Presets

const picked = [];
let shownPresets = 0;
let searches = 0;

function drawPicked() {
  $('picked').replaceChildren(
    ...picked.map((preset, i) => {
      const remove = el('button', { type: 'button', className: 'quiet', textContent: 'Remove' });
      remove.setAttribute('aria-label', `Remove ${preset.name}`);
      remove.onclick = () => {
        picked.splice(i, 1);
        drawPicked();
      };
      return el('li', {}, preset.name, remove);
    }),
  );
}

/** For so long nobody may scroll before the pictures are loaded, so that none are for what only flies by. */
const SETTLED_MS = 100;
/** The firewall blocks an address for some minutes after 3000 requests in five, so there are at most 1400 of these. */
const PICTURES_AT_ONCE = 200;
const PICTURE_EVERY_MS = 250;

/** Pictures that are in sight or close to it, and not loaded yet. With their address. */
const waiting = new Map();
const addresses = new WeakMap();
let picturesLeft = PICTURES_AT_ONCE;
let countedAt = performance.now();
let settling;

function loadPictures() {
  const now = performance.now();
  picturesLeft = Math.min(PICTURES_AT_ONCE, picturesLeft + (now - countedAt) / PICTURE_EVERY_MS);
  countedAt = now;
  for (const [image, address] of waiting) {
    if (picturesLeft < 1) {
      settling = setTimeout(loadPictures, PICTURE_EVERY_MS);
      return;
    }
    picturesLeft -= 1;
    waiting.delete(image);
    inSight.unobserve(image);
    image.src = address;
  }
}

function loadOnceSettled() {
  clearTimeout(settling);
  settling = setTimeout(loadPictures, SETTLED_MS);
}

const inSight = new IntersectionObserver(
  (entries) => {
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting) waiting.set(target, addresses.get(target));
      else waiting.delete(target);
    }
    loadOnceSettled();
  },
  { root: $('presets'), rootMargin: '200px' },
);

function presetCard(preset) {
  const image = el('img', { className: 'thumb', alt: '' });
  addresses.set(image, preset.thumbnailUrl);
  inSight.observe(image);
  // Thumbnails only exist after screening the presets.
  image.onerror = () => image.replaceWith(el('span', { className: 'thumb' }));
  const card = el(
    'button',
    { type: 'button', className: 'preset', title: `Add ${preset.name}`, tabIndex: -1 },
    image,
    el('span', { className: 'name', textContent: preset.name }),
  );
  card.onclick = () => {
    picked.push(preset);
    drawPicked();
  };
  return card;
}

/** Tab goes to one preset, and the arrow keys from there to the others. */
function reachable(card) {
  for (const other of $('presets').querySelectorAll('[tabindex="0"]')) other.tabIndex = -1;
  if (card) card.tabIndex = 0;
}

$('presets').addEventListener('focusin', ({ target }) => reachable(target));
$('presets').onkeydown = (event) => {
  const cards = [...$('presets').querySelectorAll('.preset')];
  const at = cards.indexOf(event.target);
  const columns = cards.filter(({ offsetTop }) => offsetTop === cards[0].offsetTop).length;
  const to = {
    ...{ ArrowLeft: at - 1, ArrowRight: at + 1, ArrowUp: at - columns, ArrowDown: at + columns },
    ...{ Home: 0, End: cards.length - 1 },
  }[event.key];
  if (to === undefined) return;
  event.preventDefault();
  cards[to]?.focus();
};

const newSeed = () => Math.floor(Math.random() * 2 ** 32);
/** The order of the list. The same for every page of it. */
let seed = newSeed();
let moreToShow = false;

function findPresets(page) {
  const filter = { category: $('category').value, search: $('search').value };
  return call('GET', `/v1/presets?${new URLSearchParams({ ...filter, ...page })}`);
}

async function loadPresets(offset) {
  const search = ++searches;
  // Not twice while the first answer is on its way.
  moreToShow = false;
  let found;
  try {
    found = await findPresets({ seed, offset, limit: PAGE });
  } catch (error) {
    // Scrolling on tries again.
    if (search === searches) moreToShow = offset > 0;
    throw error;
  }
  // A slower answer to an older search must not replace this one.
  if (search !== searches) return;
  const { total, presets } = found;
  if (offset === 0) {
    $('presets').replaceChildren();
    $('presets').scrollTop = 0;
  }
  $('presets').append(...presets.map(presetCard));
  if (offset === 0) reachable($('presets').querySelector('.preset'));
  shownPresets = offset + presets.length;
  moreToShow = shownPresets < total;
  $('preset-count').textContent = plural(total.toLocaleString(), 'preset');
  $('add-random').disabled = total === 0;
  if (total === 0) $('presets').append(el('p', { className: 'hint', textContent: 'No matches.' }));
  fillPresets();
}

function fillPresets() {
  const { scrollTop, clientHeight, scrollHeight } = $('presets');
  // Early enough that the next ones are there before the end is.
  if (moreToShow && scrollTop + 3 * clientHeight > scrollHeight) {
    loadPresets(shownPresets).catch((error) => show(error.message));
  }
}
$('presets').onscroll = () => {
  loadOnceSettled();
  fillPresets();
};
$('shuffle').onclick = () => {
  seed = newSeed();
  run($('shuffle'), () => loadPresets(0));
};
$('add-random').onclick = () =>
  run($('add-random'), async () => {
    const { presets } = await findPresets({ seed: newSeed(), limit: 1 });
    picked.push(...presets);
    drawPicked();
  });

const checked = (name) =>
  [...document.querySelectorAll(`[name="${name}"]:checked`)].map((input) => input.value);

function selection() {
  if (checked('mode')[0] === 'random') {
    return { mode: 'random', filter: { categories: checked('category') } };
  }
  if (picked.length === 0) throw new Error('Pick at least one preset, or choose "Surprise me"');
  return { mode: 'list', ids: picked.map(({ id }) => id) };
}

// Making a video

function refusal({ status, responseText }) {
  if (status === 413) return 'The file is too big';
  try {
    return JSON.parse(responseText).error.message;
  } catch {
    return 'The upload was refused';
  }
}

const SLICES = 16;
const SLICE_BYTES = 64 * 1024;

/**
 * Tells songs apart that have the same name, size and time. Some of a big file is enough. This isn't
 * a hash, since browsers only make those over HTTPS.
 */
async function fingerprint(file) {
  const step = Math.max(SLICE_BYTES, (file.size - SLICE_BYTES) / (SLICES - 1));
  const slices = Array.from({ length: SLICES }, (_, i) => {
    const from = Math.floor(i * step);
    return file.slice(from, from + SLICE_BYTES);
  });
  const { name, size, lastModified } = file;
  const bytes = new Uint8Array(await new Blob(slices).arrayBuffer());
  return { about: JSON.stringify([name, size, lastModified]), bytes };
}

const isSame = (a, b) =>
  a.about === b.about &&
  a.bytes.length === b.bytes.length &&
  a.bytes.every((byte, i) => byte === b.bytes[i]);

/** Uploads with progress, which fetch can't report. */
function put(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', url);
    request.upload.onprogress = ({ loaded, total }) => onProgress(loaded / total);
    request.onload = () => {
      if (request.status < 300) resolve();
      else reject(new Error(refusal(request)));
    };
    request.onerror = () => reject(new Error('The upload failed. Check your connection'));
    request.send(file);
  });
}

function checkSize({ name, size }) {
  if (size <= offer.maxUploadBytes) return;
  const most = offer.maxUploadBytes / 1024 / 1024;
  throw new Error(`${name} is too big. Choose another file, of up to ${most} MB`);
}

/** How long a song is, or null if this browser can't tell. The service can read more formats. */
function secondsOf(file) {
  const audio = el('audio', { preload: 'metadata', src: URL.createObjectURL(file) });
  return new Promise((resolve) => {
    audio.onloadedmetadata = () => resolve(Number.isFinite(audio.duration) ? audio.duration : null);
    audio.onerror = () => resolve(null);
    setTimeout(resolve, 5000, null);
  }).finally(() => URL.revokeObjectURL(audio.src));
}

async function checkLength(file, { quality, credits, maxSeconds: most }) {
  const seconds = await secondsOf(file);
  // A second more may be rounding, so the service decides.
  if (seconds === null || seconds <= most + 1) return;
  const limit =
    most < offer.maxSeconds.free
      ? `${most / 60} minutes for ${nameOf(quality)}, or another quality`
      : credits > 0
        ? `${most / 60} minutes`
        : maxMinutes();
  throw new Error(`${file.name} is ${clock(seconds)} long. Choose a song of up to ${limit}`);
}

async function submit() {
  const [file] = $('file').files;
  if (!file) throw new Error('Choose a song first');
  // All of it now, since the form can still be changed during the upload.
  const options = {
    quality: checked('quality')[0],
    fps: Number(checked('fps')[0]),
    presetSeconds: Number($('seconds').value),
    reaction: checked('reaction')[0],
    transitionSeconds: Number($('transition').value),
    presets: selection(),
  };
  const button = $('submit');
  try {
    offer ??= await call('GET', '/v1/offer');
    checkSize(file);
    const cost = costOf(options.quality, options.fps);
    if (cost === undefined) {
      throw new Error(`${options.quality} is not on offer at the moment. Choose another quality`);
    }
    await checkBudget(cost);
    await checkLength(file, kindOf(options.quality, options.fps));
    sending = true;
    await needAccount();
    const print = await fingerprint(file).catch(() => {
      throw new Error(`${file.name} can not be read anymore. Choose it again`);
    });
    if (!uploaded || !isSame(uploaded.print, print)) {
      const { id, url } = await call('POST', '/v1/uploads', { bytes: file.size });
      await put(url, file, (share) => {
        button.textContent = `Uploading, ${Math.round(share * 100)}%`;
      });
      uploaded = { print, id };
      recallSongs();
      songNames[id] = file.name;
      write('songs', JSON.stringify(songNames));
    }
    await start('/v1/renders', { uploadId: uploaded.id, ...options });
  } catch (error) {
    // Uploads are deleted after a while. The next try sends it again.
    if (error.code === 'not_found' || error.code === 'upload_missing') uploaded = null;
    throw error;
  } finally {
    sending = false;
    drawPrices();
  }
}

/** crypto.randomUUID only exists over HTTPS. */
const newKey = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16)).join('-');

/** Idempotency keys of requests that got no answer. They may have worked, and cost credits. */
const unanswered = new Map();

async function start(path, body) {
  const request = JSON.stringify([path, body]);
  const key = unanswered.get(request) ?? newKey();
  unanswered.set(request, key);
  try {
    addVideo(await call('POST', path, body, { 'idempotency-key': key }), true);
    unanswered.delete(request);
  } catch (error) {
    if (error.refused) unanswered.delete(request);
    throw error;
  }
  await showAccount();
}

// Videos

const clock = (seconds) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

const price = (credits) => (credits ? `, ${plural(credits, 'credit')}` : '');
const isWorking = ({ status }) => status === 'queued' || status === 'rendering';

function statusText({ status, error, videoUrl, expiresAt, quality, fps }) {
  if (error?.code === 'audio_too_long') {
    const most = kindOf(quality, fps)?.maxSeconds ?? offer.maxSeconds.free;
    if (most < offer.maxSeconds.free) {
      return `The song is too long. In ${nameOf(quality)}, it can be up to ${most / 60} minutes`;
    }
    return `The song is too long. It can be up to ${maxMinutes()}`;
  }
  if (status === 'failed') return error.message;
  if (!videoUrl) return 'Deleted';
  return `Kept until ${new Date(expiresAt).toLocaleString()}. Put it on YouTube or download it to keep it`;
}

function addVideo(render, first) {
  if ($(render.id)) return;
  const card = el('article', { id: render.id, className: 'video', tabIndex: -1 });
  if (first) $('videos').prepend(card);
  else $('videos').append(card);
  $('made').hidden = false;
  drawVideo(card, render);
  // On a small screen it is below the form, and has to have room for the video.
  if (first) card.scrollIntoView({ block: innerWidth < 960 ? 'start' : 'nearest' });
}

const LEAVE = 'You can close this page. The video will be here when you come back.';
const TITLE = document.title;

/** For someone in another tab. With several videos, the latest answer counts. */
function showInTitle({ status }, progress) {
  if (status === 'rendering') document.title = `${progress.percent()}% - ${TITLE}`;
  else document.title = status === 'done' && document.hidden ? `Done - ${TITLE}` : TITLE;
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && document.title.startsWith('Done')) document.title = TITLE;
});

function drawVideo(card, render) {
  const name = songNames[render.uploadId] ?? 'Song';
  const working = isWorking(render);
  const progress = working ? showProgress(render) : null;
  const focused = card.contains(document.activeElement);
  card.replaceChildren(
    el('h3', { textContent: `${name}, ${render.quality}` }),
    ...(progress
      ? [
          ...progress.elements,
          el('p', { className: 'hint', textContent: LEAVE }),
          ...notifyButton(),
        ]
      : [el('p', { className: 'hint', textContent: statusText(render) })]),
    ...(render.status === 'queued' ? [cancelButton(card, render)] : []),
    ...(render.videoUrl ? finished(card, render) : []),
  );
  if (render.status === 'failed') {
    const label = `Try other visuals${price(render.credits)}`;
    const badFile = ['bad_audio', 'slow_audio', 'audio_too_long'].includes(render.error.code);
    card.append(badFile ? otherFileButton() : retryButton(render, label, () => ({})));
  }
  if (render.videoUrl) drawKeep();
  // What had the focus is gone. Without this, the next Tab starts at the top of the page.
  if (focused) card.focus();
  if (working) watch(card, progress, render);
}

/** Draws the card again only when the status changes, so that Cancel keeps the focus. */
async function watch(card, progress, render) {
  let now = render;
  let wait = FIRST_POLL_MS;
  while (now.status === render.status) {
    await new Promise((resolve) => {
      card.askNow = resolve;
      setTimeout(resolve, wait);
    });
    if (!card.isConnected) return;
    try {
      now = await call('GET', `/v1/renders/${render.id}`);
      progress.update(now);
      showInTitle(now, progress);
      wait = now.status === 'queued' ? QUEUED_POLL_MS : FIRST_POLL_MS;
    } catch {
      // Probably a dropped connection. Keep trying, but slower.
      wait = AFTER_ERROR_MS;
    }
  }
  drawVideo(card, now);
  if (!isWorking(now)) showInTitle(now);
  if (now.status === 'done') notify('Your video is done', songNames[now.uploadId] ?? '');
  if (now.status === 'failed') notify("Your video didn't work out", statusText(now));
  if (!isWorking(now)) await showAccount().catch(() => {});
}

function cancelButton(card, render) {
  const button = el('button', { type: 'button', className: 'quiet', textContent: 'Cancel' });
  button.onclick = () =>
    run(button, async () => {
      await call('DELETE', `/v1/renders/${render.id}`);
      // The answer shows that it was canceled.
      card.askNow?.();
    });
  return button;
}

function otherFileButton() {
  const button = el('button', { type: 'button', textContent: 'Choose another file' });
  button.onclick = () => {
    $('form').scrollIntoView();
    $('file').click();
  };
  return button;
}

const costAgain = ({ quality, fps, credits }) =>
  costOf(quality, fps) === undefined ? GONE : credits;

function retryButton(render, textContent, choose) {
  const button = el('button', { type: 'button', textContent });
  button.onclick = () =>
    run(button, async () => {
      await checkBudget(render.credits);
      await start(`/v1/renders/${render.id}/retry`, choose());
    });
  return priced(button, costAgain(render));
}

/** Links work for an hour, and the page can be open for longer. */
async function freshUrl(card, render) {
  const now = await call('GET', `/v1/renders/${render.id}`);
  if (now.videoUrl) {
    await checkSending(now.videoUrl);
    return now.videoUrl;
  }
  drawVideo(card, now);
  throw new Error('This video has been deleted');
}

/** A player or a download would only say that it failed, and not that a limit is reached. */
async function checkSending(url) {
  const answer = await fetch(url, { method: 'HEAD' }).catch(() => null);
  if (![429, 503].includes(answer?.status)) return;
  // The service itself is off or busy, whatever else the answer says.
  if (answer.headers.has('lambda-web-error-type')) throw new Error(withoutAnswer(answer));
  // Only the limit for a minute says when to try again. There is no text in an answer to HEAD.
  throw new Error(
    answer.headers.has('retry-after')
      ? 'Too many requests. Wait a minute'
      : "We can't send this video again today. Try again tomorrow",
  );
}

/** Someone can have many videos, and most of them are far down the page. */
function loadWhenNear(video, cover) {
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some(({ isIntersecting }) => isIntersecting)) return;
      observer.disconnect();
      // Without a cover there is only its first picture to show. Loading that can count as a download.
      if (cover) video.poster = cover;
      else video.preload = 'metadata';
    },
    { rootMargin: '400px' },
  );
  observer.observe(video);
}

function finished(card, render) {
  const presets = render.presets.map((preset) => ({
    ...preset,
    name: preset.name ?? 'Removed preset',
  }));
  const video = el('video', { src: render.videoUrl, controls: true, preload: 'none' });
  loadWhenNear(video, render.frameUrl);
  let renewedAt = 0;
  video.onerror = () => {
    // Or a video that is really broken would be loaded forever.
    if (Date.now() - renewedAt < 60_000) return;
    renewedAt = Date.now();
    const { currentTime, paused } = video;
    freshUrl(card, render).then((url) => {
      video.src = url;
      video.currentTime = currentTime;
      if (!paused) video.play().catch(() => {});
    }, showProblem);
  };
  follow(video, render.presets);
  const rows = presets.map((preset) => {
    const keep = el('input', { type: 'checkbox', checked: true });
    keep.setAttribute('aria-label', `Keep ${preset.name}`);
    priced(keep, costAgain(render));
    keep.onchange = () => {
      // A preset is replaced everywhere it is shown.
      for (const other of rows) {
        if (other.preset.id === preset.id) other.keep.checked = keep.checked;
      }
      retry.textContent = label();
    };
    const jump = el('button', { type: 'button', textContent: preset.name });
    jump.onclick = () => {
      video.currentTime = preset.startSeconds;
      video.play();
    };
    return { preset, keep, row: el('li', {}, keep, clock(preset.startSeconds), jump) };
  });
  const choose = () => {
    const drop = rows.filter(({ keep }) => !keep.checked).map(({ preset }) => preset.id);
    return drop.length > 0 ? { drop } : {};
  };
  const label = () =>
    `${choose().drop ? 'Replace the unticked ones' : 'Replace all visuals'}${price(render.credits)}`;
  const retry = retryButton(render, label(), choose);

  const better = Object.entries({ '1080p': '1080p', '4k': '4K' })
    .filter(([quality]) => render.quality !== '4k' && quality !== render.quality)
    .map(([quality, name]) => [kindOf(quality, render.fps) ?? kindOf(quality, 30), name])
    .filter(([kind]) => kind && render.durationSeconds <= kind.maxSeconds)
    .map(([{ quality, fps, credits: cost }, name]) => {
      const slower = fps < render.fps ? ` at ${fps} frames per second` : '';
      const textContent = `${name}${slower}${price(cost)}`;
      const button = el('button', { type: 'button', className: 'quiet', textContent });
      button.title = 'Looks alike, but not identical';
      const body = {
        ...{ uploadId: render.uploadId, quality, fps },
        ...{ presetSeconds: render.presetSeconds, reaction: render.reaction },
        transitionSeconds: render.transitionSeconds,
        presets: { mode: 'list', ids: render.presets.map(({ id }) => id) },
      };
      button.onclick = () =>
        run(button, async () => {
          await checkBudget(cost);
          await start('/v1/renders', body);
        });
      return priced(button, cost);
    });

  const remove = el('button', { type: 'button', className: 'quiet', textContent: 'Delete' });
  remove.onclick = () => {
    // There is no way back, and on a phone it is next to other buttons.
    if (remove.textContent === 'Delete') {
      remove.textContent = 'Really delete it?';
      return;
    }
    run(remove, async () => {
      await call('DELETE', `/v1/renders/${render.id}`);
      card.remove();
      $('made').hidden = $('videos').children.length === 0;
    });
  };
  // Browsers ignore `download` when a link leads to another host, so the link says it too.
  const toSave = (url) => `${url}&save`;
  const download = el('a', {
    ...{ href: toSave(render.videoUrl), download: '', textContent: 'Download' },
  });
  const save = async () => {
    el('a', { href: toSave(await freshUrl(card, render)), download: '' }).click();
  };
  download.onclick = (event) => {
    event.preventDefault();
    run(download, save);
  };
  const [toYoutube, help] = youtube(render, save);
  return [
    video,
    el('p', { className: 'actions' }, toYoutube, download),
    help,
    priced(
      el('p', { className: 'hint', textContent: 'Untick what you want replaced:' }),
      costAgain(render),
    ),
    el('ol', { className: 'shown' }, ...rows.map(({ row }) => row)),
    el('div', { className: 'actions' }, retry, ...better, remove),
  ];
}

/** YouTube refuses these in titles and descriptions. */
const forYoutube = (text) => text.replace(/[<>]/g, '');
const MAX_DESCRIPTION_BYTES = 5000;

function youtubeTexts({ id, uploadId, presets }) {
  const song = songNames[uploadId]?.replace(/\.\w{2,4}$/, '') ?? 'My song';
  // Without those that were taken out since.
  const visuals = [...new Set(presets.map(({ name }) => name).filter((name) => name !== null))];
  let description = forYoutube(
    // With the id, a video can be found again when someone complains about it.
    `Warning: flashing lights.\n\nVisuals made with projectM on ${location.origin} (${id})\n\nPresets:`,
  );
  const bytes = (text) => new TextEncoder().encode(text).length;
  for (const name of visuals.map(forYoutube)) {
    if (bytes(`${description}\n${name}`) > MAX_DESCRIPTION_BYTES) break;
    description += `\n${name}`;
  }
  return { title: [...forYoutube(song)].slice(0, 100).join(''), description };
}

/** Saves the video and opens the page of YouTube that takes it, with something to paste there. */
function youtube(render, save) {
  const { title, description } = youtubeTexts(render);
  const copyable = (label, field) => {
    field.readOnly = true;
    field.setAttribute('aria-label', label);
    const button = el('button', { type: 'button', className: 'quiet', textContent: 'Copy' });
    button.setAttribute('aria-label', `Copy the ${label.toLowerCase()}`);
    button.onclick = () =>
      run(button, async () => {
        await copyFrom(field);
        button.textContent = 'Copied';
      });
    return el('div', { className: 'key' }, field, button);
  };
  const help = el(
    'div',
    { className: 'youtube', hidden: true },
    el('p', { textContent: 'Choose the video on YouTube once it is saved. To paste there:' }),
    copyable('Title', el('input', { type: 'text', value: title })),
    copyable('Description', el('textarea', { rows: 4, value: description })),
  );
  help.setAttribute('role', 'status');
  const open = el('a', {
    ...{ href: 'https://www.youtube.com/upload', target: '_blank', rel: 'noopener' },
    ...{ className: 'button', textContent: 'Upload to YouTube' },
  });
  open.onclick = () => {
    help.hidden = false;
    run(open, save);
  };
  return [open, help];
}

// Signing in

function whyNoPasskeys() {
  if (!isSecureContext) {
    return `Passkeys need an address that starts with https://, and this page is at ${location.origin}.`;
  }
  // Like 192.0.2.1.
  if (/^[\d.]+$|:/.test(location.hostname)) {
    return `Passkeys need a site with a name, and this page is at ${location.origin}.`;
  }
  if (globalThis.PublicKeyCredential?.parseCreationOptionsFromJSON) return '';
  return 'This browser has no passkeys. A newer one has.';
}
const noPasskeys = whyNoPasskeys();
const hasPasskeys = !noPasskeys;
const canSave = () => hasPasskeys || session.google;

/** Other tabs have the same cookie. */
const tabs = new BroadcastChannel('account');
tabs.onmessage = async () => {
  const before = session.account?.id;
  try {
    await showAccount();
    if (session.account?.id !== before) await begin();
  } catch (error) {
    show(error.message);
  }
};

const TITLES = { 'sign-in': 'Sign in', save: 'Save this account', buy: 'Save this account first' };
const PASSKEY = 'A passkey is your fingerprint, face or screen lock instead of a password.';
/** Why the dialog is open: `sign-in`, `save`, or `buy` to go on to the payment page. */
let purpose = 'sign-in';
/** After the first save of an account with a key, which its owner may have forgotten. */
let keyNotice = false;

function openDialog(why) {
  purpose = why;
  keyNotice = false;
  show('');
  drawSession();
  $('account-dialog').showModal();
}

function dialogText() {
  if (isSaved()) return 'You can get back into this account with:';
  if (!canSave()) {
    return purpose === 'buy'
      ? `Your credits will only be in this browser, since you can't sign in here. ${noPasskeys} ${
          session.keysOpenAccounts
            ? 'To get to them from elsewhere, first create a key at the bottom of the page, and keep it.'
            : 'If it forgets you, they are gone. In a browser with passkeys, you can save the account before you buy.'
        }`
      : `You can't sign in here. ${noPasskeys} You can still make videos. Only this browser will have them.`;
  }
  const passkey = ` ${noPasskeys || PASSKEY}`;
  if (purpose === 'sign-in') return `Get to your videos and credits from anywhere.${passkey}`;
  const reason =
    purpose === 'buy'
      ? 'Then your credits are safe, even if this browser forgets you.'
      : 'Then you can get back to your videos and credits, even if this browser forgets you.';
  return `${reason}${passkey}`;
}

function signInRow({ id, provider, createdAt }) {
  const since = new Date(createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const name = provider === 'passkey' ? `Passkey, added ${since}` : 'Google';
  const remove = el('button', { type: 'button', className: 'quiet', textContent: 'Remove' });
  remove.setAttribute('aria-label', `Remove ${name}`);
  remove.onclick = () =>
    run(remove, async () => {
      await confirmed((change) =>
        change('DELETE', `/v1/session/sign-ins/${provider}/${encodeURIComponent(id)}`),
      );
      await showAccount();
    });
  // The last one has to stay.
  remove.hidden = session.signIns.length < 2;
  return el('li', {}, name, remove);
}

/** Plainly, since we have no address to send a way back to. */
function onlyWay() {
  if (session.signIns.length !== 1) return '';
  if (session.signIns[0].provider !== 'passkey') {
    return `If you lose your Google account, nobody can get you back in, not even us.${hasPasskeys ? ' So add a passkey too.' : ''}`;
  }
  const google = session.google ? ', or connect Google' : '';
  return `If you lose this passkey, nobody can get you back in, not even us. So add another one on a second device${google}.`;
}

/** Everything that depends on who is here, except for credits and videos. */
function drawSession() {
  const saved = isSaved();
  $('open-account').textContent = saved ? 'Account' : 'Sign in';
  $('dialog-title').textContent = saved
    ? 'Your account'
    : purpose === 'buy' && !canSave()
      ? 'Before you buy'
      : TITLES[purpose];
  $('dialog-text').textContent = dialogText();
  $('key-notice').hidden = !keyNotice || !saved;
  $('replaced-key').hidden = !$('dialog-key').value;
  $('replace-key').hidden = Boolean($('dialog-key').value);
  $('key-notice-text').textContent = $('dialog-key').value
    ? 'The old key has stopped working. Copy the new one now. We will not show it again.'
    : 'This account has a key for scripts. Whoever has it can still spend the credits and see the videos.';
  $('after-key').textContent = purpose === 'buy' ? 'Go on to payment' : 'Done';
  $('only-way').textContent = onlyWay();
  $('only-way').hidden = !onlyWay();
  $('sign-ins').hidden = !saved;
  $('sign-ins').replaceChildren(...session.signIns.map(signInRow));

  const [save, use, google] = [$('save-passkey'), $('use-passkey'), $('use-google')];
  $('ways').append(
    ...(purpose === 'sign-in' && !saved ? [use, google, save] : [save, google, use]),
  );
  save.hidden = !hasPasskeys;
  use.hidden = !hasPasskeys || saved;
  google.hidden = !session.google || session.signIns.some(({ provider }) => provider === 'google');
  const best = saved ? null : $('ways').querySelector('button:not([hidden])');
  for (const button of [save, use, google]) button.classList.toggle('quiet', button !== best);
  save.textContent = saved ? 'Add another passkey' : `${SAVE[purpose]} a passkey`;
  google.textContent = saved ? 'Connect Google' : 'Continue with Google';

  $('buy-anyway').hidden = purpose !== 'buy' || saved || canSave();
  $('moving').hidden = saved || !session.account || !canSave();
  $('moving').textContent =
    'If you sign in to an account you already have, your videos and the credits you bought move there. ' +
    `Free credits don't${session.hasKey ? ', and the key for scripts stops working' : ''}.`;
  $('leaving').hidden = !saved;
  $('key-stays').hidden = !saved || !session.hasKey;
  for (const button of document.querySelectorAll('.delete-all')) {
    // Asks again, since it may be about another account now.
    button.textContent = DELETE_ALL;
    button.hidden = !session.account;
  }
  $('script-keys').hidden = session.keysOpenAccounts;
  $('create-key').hidden = session.hasKey;
  $('revoke-key').hidden = !session.hasKey;
  if (!session.hasKey) $('new-key').hidden = true;
  $('key-state').textContent = session.hasKey
    ? $('new-key').hidden
      ? 'This account has a key. If you lost it, revoke it and create another.'
      : 'Copy it now. We will not show it again.'
    : 'This account has no key.';
  drawKeep();
}

/** Once someone has a video, there is something to keep. */
function drawKeep() {
  $('keep').hidden = isSaved() || !canSave() || !$('videos').querySelector('video');
}

const SAVE = { 'sign-in': 'New here? Create', save: 'Save with', buy: 'Save with' };

/** Shows the browser's own dialog for passkeys. */
async function askBrowser(ask) {
  try {
    return (await ask()).toJSON();
  } catch (error) {
    if (error.name === 'InvalidStateError') {
      throw new Error('This device has a passkey for this account already');
    }
    if (error.name === 'NotAllowedError') throw new Error('No passkey was used. You can try again');
    throw error;
  }
}

async function savePasskey() {
  const wasSaved = isSaved();
  await needAccount();
  await confirmed(async (change) => {
    const options = await change('POST', '/v1/session/passkeys/options');
    const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options);
    const passkey = await askBrowser(() => navigator.credentials.create({ publicKey }));
    await change('POST', '/v1/session/passkeys', passkey);
  });
  await showAccount();
  tabs.postMessage('changed');
  if (wasSaved) return;
  if (session.hasKey) showKeyNotice();
  else await finishDialog();
}

function showKeyNotice() {
  keyNotice = true;
  $('dialog-key').value = '';
  drawSession();
}

/** Both can bring a new cookie, which must not replace the one of an account that another tab makes. */
const signInCall = (path, body, headers) =>
  exclusively(() => withinLock('POST', path, body, headers));

async function provePasskey() {
  const options = await signInCall('/v1/session/sign-in/options');
  const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
  const passkey = await askBrowser(() => navigator.credentials.get({ publicKey }));
  await signInCall('/v1/session/sign-in', passkey);
}

/** Leaves the page, which remembers why until people come back. */
async function goToGoogle(why, startGoogle = () => signInCall('/v1/session/google')) {
  const { url } = await startGoogle();
  const left = { why, id: session.account?.id, wasSaved: isSaved() };
  try {
    sessionStorage.setItem('left', JSON.stringify(left));
  } catch {}
  location.href = url;
}

/** Says which account the page means, since another tab may have opened a different one. */
const shown = (id) => ({ 'x-account': id ?? '' });

/**
 * For permanent changes to the account that the page shows now. Some need a recent sign-in. This
 * asks for one if so, and then makes the change after all.
 */
async function confirmed(action) {
  const id = session.account?.id;
  const change = (method, path, body) => call(method, path, body, shown(id));
  try {
    return await action(change, id);
  } catch (error) {
    if (error.code !== 'confirm_first') throw error;
  }
  const has = (name) => session.signIns.some(({ provider }) => provider === name);
  if (hasPasskeys && has('passkey')) {
    try {
      await provePasskey();
    } catch (error) {
      if (!has('google')) throw error;
      throw new Error(`${error.message}, or sign out and in again with Google`);
    }
    await showAccount();
    if (session.account?.id === id) return action(change, id);
    tabs.postMessage('changed');
    await begin();
    throw new Error('That passkey is for another account, which is open now. Nothing was changed');
  }
  if (!has('google')) throw new Error(`Sign in again first, with your passkey. ${noPasskeys}`);
  await goToGoogle('confirm');
  throw new Error('Sign in with Google again, and then repeat this');
}

/** Why someone went to Google from this tab. */
function takeLeft() {
  try {
    const left = JSON.parse(sessionStorage.getItem('left'));
    sessionStorage.removeItem('left');
    return left;
  } catch {
    return null;
  }
}

/** Someone who goes back without signing in may do something else now. */
addEventListener('pageshow', (event) => {
  if (!isOpen) return;
  if (event.persisted) takeLeft();
});

async function signInWithPasskey() {
  await provePasskey();
  tabs.postMessage('changed');
  await begin();
  await finishDialog();
}

async function finishDialog() {
  if (purpose === 'buy') await checkout();
  $('account-dialog').close();
}

$('open-account').onclick = () => openDialog('sign-in');
$('keep-save').onclick = () => openDialog('save');
$('close-dialog').onclick = () => $('account-dialog').close();
$('save-passkey').onclick = () => run($('save-passkey'), savePasskey);
$('use-passkey').onclick = () => run($('use-passkey'), signInWithPasskey);
$('use-google').onclick = () =>
  run($('use-google'), () =>
    isSaved()
      ? confirmed((_, id) =>
          goToGoogle('link', () =>
            signInCall('/v1/session/google?link=true', undefined, shown(id)),
          ),
        )
      : goToGoogle(purpose),
  );
$('after-key').onclick = () => run($('after-key'), finishDialog);
$('replace-key').onclick = () =>
  run($('replace-key'), async () => {
    const { apiKey } = await confirmed((change) =>
      change('POST', '/v1/session/key?replace=true').catch((error) => {
        if (error.refused !== undefined) throw error;
        // It may have worked, and then nobody has seen the new key.
        throw new Error(
          'We got no answer, so the old key may have stopped working. Replace it again to get a new one',
        );
      }),
    );
    $('dialog-key').value = apiKey;
    await showAccount();
  });
$('buy-anyway').onclick = () => run($('buy-anyway'), checkout);
for (const [id, path] of [
  ['sign-out', '/v1/session'],
  ['sign-out-everywhere', '/v1/session?everywhere=true'],
]) {
  $(id).onclick = () =>
    run($(id), async () => {
      await call('DELETE', path);
      tabs.postMessage('changed');
      await begin();
      $('account-dialog').close();
    });
}

const DELETE_ALL = 'Delete everything';
for (const button of document.querySelectorAll('.delete-all')) {
  button.onclick = () => {
    if (button.textContent === DELETE_ALL) {
      button.textContent = 'Really delete all videos, credits and the account?';
      return;
    }
    run(button, async () => {
      await confirmed((change) => change('DELETE', '/v1/account'));
      let message = '';
      // Those from before are part of everything.
      if (!$('earlier').hidden) {
        try {
          const opened = await exchangeKeys({ move: true, id: null });
          if (opened) await call('DELETE', '/v1/account', undefined, shown(opened));
          write('oldKeys', null);
        } catch (error) {
          // Another tab has opened an account since, which now offers to move them.
          if (error.code !== 'other_account') throw error;
          message =
            'The account was deleted, but the older ones were not, since another tab has opened an account';
        }
      } else write('oldKeys', null);
      songNames = {};
      write('songs', null);
      tabs.postMessage('changed');
      await begin();
      $('account-dialog').close();
      show(message);
    });
  };
}

async function copyFrom(field) {
  field.select();
  try {
    await navigator.clipboard.writeText(field.value);
  } catch {
    // Not allowed, or not there without HTTPS.
    throw new Error('This browser does not let us copy. Copy the selected text yourself');
  }
}

$('create-key').onclick = () =>
  run($('create-key'), async () => {
    await needAccount();
    const { apiKey } = await confirmed((change) => change('POST', '/v1/session/key'));
    $('key').value = apiKey;
    $('new-key').hidden = false;
    session.hasKey = true;
    drawSession();
  });
for (const [button, input] of [
  ['copy-key', 'key'],
  ['copy-dialog-key', 'dialog-key'],
]) {
  $(button).onclick = () =>
    run($(button), async () => {
      await copyFrom($(input));
    });
}
$('revoke-key').onclick = () =>
  run($('revoke-key'), async () => {
    await confirmed((change) => change('DELETE', '/v1/session/key'));
    await showAccount();
  });

$('key-form').onsubmit = (event) => {
  event.preventDefault();
  run($('use-key'), async () => {
    const body = { keys: [$('other-key').value.trim()], move: true };
    const answer = await call('POST', '/v1/session/exchange', body, shown(session.account?.id));
    const { unknown, needsSignIn, forScripts } = answer;
    if (unknown.length > 0) throw new Error('We do not know this key');
    if (forScripts.length > 0) throw new Error('This key is only for scripts');
    if (needsSignIn.length > 0)
      throw new Error('The account of this key has a sign-in. Sign in to it instead');
    $('other-key').value = '';
    tabs.postMessage('changed');
    await begin();
  });
};

let hasSavedAccount = false;

/**
 * Returns the account that this opened, if any. With `move`, `id` is the account that they go to.
 *
 * This page used to keep API keys, the only way to someone's videos and credits. Now the first one
 * becomes a session. The others stay until someone wants to move them, since that has a price. One
 * that nobody knows stays too, since that could be our mistake, and so does one whose account has a
 * sign-in that this browser hasn't used, since the key still works for scripts.
 */
async function exchangeKeys({ move = false, id = null } = {}) {
  const kept = () => [read('apiKey'), ...JSON.parse(read('oldKeys') ?? '[]')].filter((key) => key);
  if (kept().length === 0) return null;
  return exclusively(async () => {
    // Another tab may have been faster.
    const keys = kept();
    if (keys.length === 0) return null;
    const headers = move ? shown(id) : {};
    const answer = await withinLock('POST', '/v1/session/exchange', { keys, move }, headers);
    const { unknown, others, needsSignIn, opened } = answer;
    const stay = [...unknown, ...others, ...needsSignIn];
    const left = keys.filter((_, i) => stay.includes(i));
    $('earlier').hidden = others.length === 0;
    write('apiKey', null);
    write('oldKeys', left.length > 0 ? JSON.stringify(left) : null);
    hasSavedAccount = needsSignIn.length > 0;
    return opened;
  });
}

$('move-earlier').onclick = () =>
  run($('move-earlier'), async () => {
    await exchangeKeys({ move: true, id: session.account?.id });
    tabs.postMessage('changed');
    await begin();
  });

// Page

/** Nothing can be dropped with a finger. */
const NO_FILE = matchMedia('(pointer: coarse)').matches
  ? 'Choose a song'
  : 'Choose a song, or drop it here';
$('file-name').textContent = NO_FILE;

function showFile() {
  const [file] = $('file').files;
  show('');
  try {
    if (offer && file) checkSize(file);
  } catch (error) {
    $('file').value = '';
    show(error.message);
  }
  $('file-name').textContent = $('file').files[0]?.name ?? NO_FILE;
}

async function showCategories() {
  const { categories } = await call('GET', '/v1/preset-categories');
  $('categories').replaceChildren(
    ...categories.map(({ name }) =>
      el('label', {}, el('input', { type: 'checkbox', name: 'category', value: name }), ` ${name}`),
    ),
  );
  $('category').append(...categories.map(({ name }) => el('option', { textContent: name })));
}

/** What can go wrong at Google, which sends people back here. */
const PROBLEMS = {
  sign_in_failed: 'Signing in with Google did not work. Please try again',
  conflict:
    'This Google account belongs to another account here, or yours is connected to another one',
  busy: 'So many people are here today that we take nothing new. Try again tomorrow',
  rate_limited: 'There were too many new accounts from your address today. Try again tomorrow',
};

/** The account that something was just paid for. */
let buyer = null;

/** Another tab may have signed in to a different account since. */
async function drawPaid() {
  if (buyer === null) return;
  const { isBuyer = true } = await call('GET', `/v1/session?${new URLSearchParams({ buyer })}`);
  $('paid').textContent = `Thank you, your payment went through. ${
    isBuyer
      ? 'The credits show up above in a moment.'
      : "The credits went to the account that you bought them with, which isn't the one that is open here now. Sign in to that one to use them."
  }`;
  $('paid').hidden = false;
}

/** What someone went to Google for. */
async function goOn({ why, id, wasSaved }) {
  const isSame = session.account?.id === id;
  if (why === 'confirm') {
    openDialog('sign-in');
    show(
      isSame
        ? 'Thank you, we know that it is you. Now repeat what you wanted to do'
        : 'That Google account is for another account, which is open now. Nothing was changed',
    );
  } else if (!wasSaved && isSaved()) {
    if (isSame && session.hasKey) {
      openDialog(why);
      showKeyNotice();
    } else if (why === 'buy') await run($('open-account'), checkout);
  }
}

/** The provider tells us about a payment on its own, which can take a few seconds. */
async function welcomeBack() {
  if (hasSavedAccount && !isSaved()) show('Sign in to get to the account you have saved');
  const left = takeLeft();
  const query = new URLSearchParams(location.search);
  if (query.has('problem')) {
    history.replaceState(null, '', '/');
    show(PROBLEMS[query.get('problem')] ?? 'That did not work. Please try again');
  }
  if (query.has('signed-in')) {
    history.replaceState(null, '', '/');
    tabs.postMessage('changed');
    if (left) await goOn(left);
  }
  if (!query.has('paid')) return;
  history.replaceState(null, '', '/');
  buyer = query.get('paid');
  await drawPaid();
  tabs.postMessage('changed');
  const before = account.credits;
  for (const wait of [2, 3, 5, 10, 20]) {
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    await showAccount().catch(() => {});
    if (account.credits !== before) return tabs.postMessage('changed');
  }
}

/** As long as we keep songs. After that, one that failed can't be tried again. */
const KEEP_FAILED_MS = 3 * 24 * 60 * 60 * 1000;
const isWorthShowing = ({ status, videoUrl, createdAt }) =>
  status === 'failed'
    ? Date.now() - Date.parse(createdAt) < KEEP_FAILED_MS
    : status !== 'done' || videoUrl !== null;

let begins = 0;
/** Shows what belongs to the current account, or what a new one would get. */
async function begin() {
  const turn = ++begins;
  uploaded = null;
  $('videos').replaceChildren();
  $('made').hidden = true;
  // A new key that is still shown belongs to the account from before.
  $('key').value = '';
  $('dialog-key').value = '';
  $('new-key').hidden = true;
  await showAccount();
  await drawPaid();
  if (!session.account) return;
  const { renders } = await call('GET', '/v1/renders');
  if (turn !== begins) return;
  for (const render of renders) if (isWorthShowing(render)) addVideo(render, false);
}

$('file').onchange = showFile;

// Anywhere on the page, since the browser would open a file that misses the box.
const dragsFile = ({ dataTransfer }) => isOpen && dataTransfer?.types.includes('Files');
const dragged = (on) => {
  $('drop').classList.toggle('over', on);
  reveal(on);
};
addEventListener('dragover', (event) => {
  if (!dragsFile(event)) return;
  event.preventDefault();
  dragged(true);
});
addEventListener('dragleave', ({ relatedTarget }) => {
  if (!relatedTarget) dragged(false);
});
addEventListener('drop', (event) => {
  if (!dragsFile(event)) return;
  event.preventDefault();
  dragged(false);
  $('file').files = event.dataTransfer.files;
  showFile();
});

// Songs to try it with, and what we made of them

const samplePresets = [];
let sample;
let load;

/** With its picture, and a button in place of the controls until someone plays it. */
function showSample(chosen) {
  sample = chosen;
  samplePresets.splice(0, Infinity, ...chosen.presets);
  $('sample').poster = `/samples/${chosen.id}.jpg`;
  for (const button of $('sample-names').children) {
    button.setAttribute('aria-pressed', button.value === chosen.id);
  }
}

function canPlaySample(isReady) {
  $('sample').controls = !isReady;
  $('play-sample').hidden = !isReady;
}

function playSample() {
  $('sample-problem').hidden = true;
  canPlaySample(false);
  load(`/samples/${sample.video}`);
}

/** Puts it where a file from the computer goes, so the rest works the same. */
async function useSample({ id, title }) {
  const response = await fetch(`/samples/${id}.mp3`).catch(() => null);
  if (!response?.ok) throw new Error('We could not get that song. Try again');
  const files = new DataTransfer();
  files.items.add(new File([await response.blob()], `${title}.mp3`, { type: 'audio/mpeg' }));
  $('file').files = files.files;
  showFile();
  $('drop').scrollIntoView({ block: 'nearest' });
}

async function showSamples() {
  const response = await fetch('/samples/index.json', { cache: 'no-cache' }).catch(() => null);
  if (!response?.ok) return;
  const { by, samples } = await response.json();
  if (samples.length === 0) return;
  $('sample-names').replaceChildren(
    ...samples.map((one) => {
      const button = el('button', { type: 'button', value: one.id, textContent: one.title });
      button.className = 'quiet';
      button.onclick = () => {
        showSample(one);
        playSample();
      };
      return button;
    }),
  );
  const artist = by.url ? el('a', { href: by.url, textContent: by.name }) : by.name;
  $('sample-credit').replaceChildren('Music by ', artist, '. ');
  const video = el('video', { id: 'sample', playsInline: true });
  $('play-sample').before(video);
  const { createPlayer } = await import('/player.js');
  load = await createPlayer(video, () => {
    $('sample-problem').hidden = false;
    canPlaySample(true);
  });
  $('play-sample').onclick = () => {
    playSample();
    video.focus();
  };
  showSample(samples[0]);
  follow(video, samplePresets);
  video.addEventListener('ended', () => {
    const next = samples[samples.indexOf(sample) + 1];
    if (!next) return;
    showSample(next);
    playSample();
  });
  $('samples').hidden = false;
  $('use-sample').onclick = () => run($('use-sample'), () => useSample(sample));
  const other = samples[Math.floor(Math.random() * samples.length)];
  $('borrow').textContent = `No song at hand? Try "${other.title}"`;
  $('borrow').hidden = false;
  $('borrow').onclick = () => run($('borrow'), () => useSample(other));
}
showSamples();

for (const input of document.querySelectorAll('[name="mode"]')) {
  input.onchange = () => {
    const own = checked('mode')[0] === 'list';
    $('picker').hidden = !own;
    $('random').hidden = own;
    if (own && shownPresets === 0) run($('shuffle'), () => loadPresets(0));
  };
}
let typing;
$('search').oninput = () => {
  clearTimeout(typing);
  typing = setTimeout(() => run($('shuffle'), () => loadPresets(0)), 250);
};
$('search').onkeydown = (event) => {
  if (event.key === 'Enter') event.preventDefault();
};
$('category').onchange = () => run($('shuffle'), () => loadPresets(0));
for (const input of document.querySelectorAll('[name="quality"], [name="fps"]')) {
  input.onchange = () => drawPrices();
}
$('form').onsubmit = (event) => {
  event.preventDefault();
  run($('submit'), submit);
};
if (isOpen) {
  run($('submit'), () => Promise.all([showCategories(), exchangeKeys().finally(begin)])).then(
    welcomeBack,
  );
}
