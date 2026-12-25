import { follow, reveal } from './stage.js';

const $ = (id) => document.getElementById(id);
const PAGE = 60;
const FIRST_POLL_MS = 1500;

/** Builds an element. Text goes in as text, so preset names can't inject markup. */
function el(tag, props = {}, ...children) {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children);
  return element;
}

function show(message) {
  $('message').hidden = !message;
  $('message').textContent = message;
}

// What this browser remembers. It may not let us, and then the page works until it is closed.

let forgetful = false;

function read(name) {
  try {
    return localStorage.getItem(name);
  } catch {
    forgetful = true;
    return null;
  }
}

function write(name, value) {
  try {
    if (value) localStorage.setItem(name, value);
    else localStorage.removeItem(name);
  } catch {
    forgetful = true;
  }
}

let apiKey = null;
let oldKeys = [];
let songNames = {};
/** The last file that was uploaded, so that it doesn't have to be sent twice. */
let uploaded = null;

/** Reads it all again before each change, since other tabs change it too. */
function recall() {
  const key = read('apiKey');
  if (forgetful) return;
  apiKey = key;
  oldKeys = JSON.parse(read('oldKeys') ?? '[]');
  songNames = JSON.parse(read('songs') ?? '{}');
}
recall();

/** The key is the only way to someone's videos and credits, so an old one is never thrown away. */
function useKey(key) {
  recall();
  setKeys(
    key,
    [...oldKeys, apiKey].filter((old) => old && old !== key),
  );
}

/** After its account has been deleted. */
function dropKey(key) {
  recall();
  setKeys(
    key === apiKey ? null : apiKey,
    oldKeys.filter((old) => old !== key),
  );
}

function setKeys(key, old) {
  apiKey = key;
  oldKeys = old;
  uploaded = null;
  write('apiKey', apiKey);
  write('oldKeys', oldKeys.length > 0 ? JSON.stringify(oldKeys) : null);
  drawKeys();
}

/**
 * One tab at a time, in browsers that can do that. What a tab stores reaches the others a little
 * later than the lock does, so the lock is kept for a second more. This tab doesn't wait for that.
 */
function exclusively(work) {
  if (!navigator.locks) return work();
  return new Promise((resolve) => {
    let done;
    const start = () => {
      done ??= work();
      resolve(done);
      return done;
    };
    navigator.locks
      .request('account', async () => {
        await start();
        await new Promise((release) => setTimeout(release, 1000));
      })
      // The work failed, which the caller hears about, or the browser refused the lock.
      .catch(start)
      .catch(() => {});
  });
}

// API

/** How far this computer's clock is behind the server's. */
let clockBehindMs = 0;

async function call(method, path, body, headers = {}, key = apiKey) {
  let response;
  let answer;
  try {
    response = await fetch(path, {
      method,
      headers: {
        ...headers,
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    clockBehindMs = Date.parse(response.headers.get('date')) - Date.now() || 0;
    if (response.status === 204) return null;
    answer = await response.json();
  } catch {
    throw new Error('We got no answer. Check your connection, then try again');
  }
  if (response.ok) return answer;
  const { code, message } = answer.error;
  throw Object.assign(new Error(message), { code, refused: response.status < 500 });
}

/** Prices, limits and what a new account gets. The numbers on the page come from here. */
let offer;
let account = { credits: 0, freeRendersLeft: 0 };

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const costOf = (quality, fps = 30) =>
  offer.prices.find((price) => price.quality === quality && price.fps === fps).credits;
const canPay = (credits) => credits <= account.credits;

let signingUp = null;
/** Only once it is needed: the number of new accounts from one address is limited. */
function needAccount() {
  signingUp ??= exclusively(async () => {
    // Another tab may have made one.
    recall();
    if (!apiKey) useKey((await call('POST', '/v1/accounts')).apiKey);
  }).finally(() => {
    signingUp = null;
  });
  return signingUp;
}

async function getAccount() {
  if (!apiKey) {
    offer = await call('GET', '/v1/offer');
    return offer.newAccount;
  }
  const key = apiKey;
  try {
    return await call('GET', '/v1/account');
  } catch (error) {
    if (error.code !== 'unauthorized') throw error;
    // Could be our mistake, so don't replace the key without asking.
    const start = el('button', { type: 'button', textContent: 'Start with a new key' });
    start.onclick = () => {
      recall();
      if (apiKey === key) useKey(null);
      run(start, begin);
    };
    $('account').replaceChildren(start);
    throw new Error('We do not know the key in this browser. Try again later, or start over');
  }
}

async function showAccount() {
  offer ??= await call('GET', '/v1/offer');
  account = await getAccount();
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

/** Shown only to those who have or can buy the credits for it. */
function priced(element, credits) {
  element.dataset.credits = credits;
  element.hidden = !offer.creditsForSale && !canPay(credits);
  return element;
}

/** Says what everything costs, and takes away what this account has no way to pay for. */
function drawPrices() {
  if (!offer) return;
  const { creditsForSale, maxUploadBytes, freeRendersPerDay } = offer;
  $('limits').textContent =
    `Up to ${maxMinutes()}, and ${maxUploadBytes / 1024 / 1024} MB. ` +
    `${freeRendersPerDay} free videos a day.`;
  const locked = [];
  for (const input of document.querySelectorAll('[name="quality"]')) {
    const cost = costOf(input.value);
    input.nextElementSibling.textContent = price(cost) || ', free';
    input.disabled = !creditsForSale && !canPay(cost);
    if (!input.disabled) continue;
    locked.push(input.parentElement.textContent.trim().split(',')[0]);
    if (input.checked) document.querySelector('[name="quality"]').checked = true;
  }
  for (const element of document.querySelectorAll('[data-credits]')) {
    priced(element, Number(element.dataset.credits));
  }
  const cost = costOf(checked('quality')[0]);
  if (!sending) $('submit').textContent = `Make the video${price(cost)}`;
  const hint =
    locked.length > 0
      ? `${locked.join(' and ')} ${locked.length > 1 ? 'cost' : 'costs'} more credits than you have, and they are not for sale yet`
      : canPay(cost)
        ? ''
        : tooFew(cost);
  $('quality-hint').textContent = hint;
  $('quality-hint').hidden = !hint;
}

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

async function buyCredits() {
  await needAccount();
  const { url } = await call('POST', '/v1/checkout');
  location.href = url;
}

/** Runs a button's action once at a time and shows what went wrong. */
async function run(button, action) {
  show('');
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    show(error.message);
    $('message').scrollIntoView({ block: 'nearest' });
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

function presetCard(preset) {
  const image = el('img', {
    className: 'thumb',
    src: preset.thumbnailUrl,
    alt: '',
    loading: 'lazy',
  });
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
$('presets').onscroll = fillPresets;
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

const sameFile = (a, b) =>
  a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;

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

async function checkLength(file, paid) {
  const seconds = await secondsOf(file);
  const most = paid ? offer.maxSeconds.paid : offer.maxSeconds.free;
  // A second more may be rounding, so the service decides.
  if (seconds === null || seconds <= most + 1) return;
  const limit = paid ? `${most / 60} minutes` : maxMinutes();
  throw new Error(`${file.name} is ${clock(seconds)} long. Choose a song of up to ${limit}`);
}

async function submit() {
  const [file] = $('file').files;
  if (!file) throw new Error('Choose a song first');
  // All of it now, since the form can still be changed during the upload.
  const options = {
    quality: checked('quality')[0],
    presetSeconds: Number($('seconds').value),
    presets: selection(),
  };
  const button = $('submit');
  try {
    offer ??= await call('GET', '/v1/offer');
    checkSize(file);
    const cost = costOf(options.quality);
    await checkBudget(cost);
    await checkLength(file, cost > 0);
    sending = true;
    await needAccount();
    if (!uploaded || !sameFile(uploaded.file, file)) {
      const { id, url } = await call('POST', '/v1/uploads');
      await put(url, file, (share) => {
        button.textContent = `Uploading, ${Math.round(share * 100)}%`;
      });
      uploaded = { file, id };
      recall();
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

/** Idempotency keys of requests that got no answer. They may have worked, and cost credits. */
const unanswered = new Map();

async function start(path, body) {
  const request = JSON.stringify([path, body]);
  const key = unanswered.get(request) ?? crypto.randomUUID();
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

function statusText({ status, queuePosition, error, videoUrl, expiresAt }) {
  if (status === 'queued') return queuePosition ? `${queuePosition} ahead in line` : 'Up next';
  if (status === 'rendering') return 'Rendering. This takes about as long as the song';
  if (error?.code === 'audio_too_long') {
    return `The song is too long. It can be up to ${maxMinutes()}`;
  }
  if (status === 'failed') return error.message;
  return videoUrl ? `Kept until ${new Date(expiresAt).toLocaleString()}` : 'Deleted';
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

/** Counts up while a video is made. By the server's clock, since this one may be wrong. */
setInterval(() => {
  for (const time of document.querySelectorAll('time[data-since]')) {
    const seconds = (Date.now() + clockBehindMs - Number(time.dataset.since)) / 1000;
    time.textContent = clock(Math.max(0, seconds));
  }
}, 1000);

function progress(render) {
  const time = el('time', { textContent: '0:00' });
  time.dataset.since = Date.parse(render.createdAt);
  const leave = forgetful
    ? 'Keep this page open.'
    : 'You can close this page. The video will be here when you come back.';
  return [el('progress'), el('p', { className: 'hint' }, time, ` since you asked. ${leave}`)];
}

function drawVideo(card, render) {
  const name = songNames[render.uploadId] ?? 'Song';
  const working = isWorking(render);
  const hint = el('p', { className: 'hint', textContent: statusText(render) });
  const focused = card.contains(document.activeElement);
  card.replaceChildren(
    el('h3', { textContent: `${name}, ${render.quality}` }),
    hint,
    ...(working ? progress(render) : []),
    ...(render.status === 'queued' ? [cancelButton(render)] : []),
    ...(render.videoUrl ? finished(card, render) : []),
  );
  if (render.status === 'failed') {
    const label = `Try other visuals${price(render.credits)}`;
    const badFile = ['bad_audio', 'audio_too_long'].includes(render.error.code);
    card.append(badFile ? otherFileButton() : retryButton(render, label, () => ({})));
  }
  // What had the focus is gone. Without this, the next Tab starts at the top of the page.
  if (focused) card.focus();
  if (working) watch(card, hint, render);
}

/** Draws the card again only when the status changes, so that Cancel keeps the focus. */
async function watch(card, hint, render) {
  let now = render;
  let wait = FIRST_POLL_MS;
  while (now.status === render.status) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    if (!card.isConnected) return;
    try {
      now = await call('GET', `/v1/renders/${render.id}`);
      hint.textContent = statusText(now);
      wait = FIRST_POLL_MS;
    } catch {
      // Probably a dropped connection. Keep trying, but slower.
      wait = FIRST_POLL_MS * 5;
    }
  }
  drawVideo(card, now);
  if (!isWorking(now)) await showAccount().catch(() => {});
}

function cancelButton(render) {
  const button = el('button', { type: 'button', className: 'quiet', textContent: 'Cancel' });
  // The next poll shows that it was canceled.
  button.onclick = () => run(button, () => call('DELETE', `/v1/renders/${render.id}`));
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

function retryButton(render, textContent, choose) {
  const button = el('button', { type: 'button', textContent });
  button.onclick = () =>
    run(button, async () => {
      await checkBudget(render.credits);
      await start(`/v1/renders/${render.id}/retry`, choose());
    });
  return priced(button, render.credits);
}

/** Links work for an hour, and the page can be open for longer. */
async function freshUrl(card, render) {
  const now = await call('GET', `/v1/renders/${render.id}`);
  if (now.videoUrl) return now.videoUrl;
  drawVideo(card, now);
  throw new Error('This video has been deleted');
}

function finished(card, render) {
  const video = el('video', { src: render.videoUrl, controls: true, preload: 'metadata' });
  let renewedAt = 0;
  video.onerror = () => {
    // Or a video that is really broken would be loaded forever.
    if (Date.now() - renewedAt < 60_000) return;
    renewedAt = Date.now();
    const { currentTime, paused } = video;
    freshUrl(card, render).then(
      (url) => {
        video.src = url;
        video.currentTime = currentTime;
        if (!paused) video.play().catch(() => {});
      },
      (error) => show(error.message),
    );
  };
  follow(video, render.presets);
  const rows = render.presets.map((preset) => {
    const keep = el('input', { type: 'checkbox', checked: true });
    keep.setAttribute('aria-label', `Keep ${preset.name}`);
    priced(keep, render.credits);
    keep.onchange = () => {
      // A preset is replaced everywhere it is shown.
      for (const other of rows) {
        if (other.preset.id === preset.id) other.keep.checked = keep.checked;
      }
      retry.textContent = label();
    };
    const jump = el('button', { type: 'button', textContent: preset.name ?? 'Removed preset' });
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
    .map(([quality, name]) => {
      const cost = costOf(quality);
      const textContent = `${name}${price(cost)}`;
      const button = el('button', { type: 'button', className: 'quiet', textContent });
      button.title = 'Looks alike, but not identical';
      const body = {
        ...{ uploadId: render.uploadId, quality, presetSeconds: render.presetSeconds },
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
  remove.onclick = () =>
    run(remove, async () => {
      await call('DELETE', `/v1/renders/${render.id}`);
      card.remove();
      $('made').hidden = $('videos').children.length === 0;
    });
  const download = el('a', { href: render.videoUrl, download: '', textContent: 'Download' });
  download.onclick = (event) => {
    event.preventDefault();
    run(download, async () => {
      el('a', { href: await freshUrl(card, render), download: '' }).click();
    });
  };
  return [
    video,
    el('p', {}, download),
    priced(
      el('p', { className: 'hint', textContent: 'Untick what you want replaced:' }),
      render.credits,
    ),
    el('ol', { className: 'shown' }, ...rows.map(({ row }) => row)),
    el('div', { className: 'actions' }, retry, ...better, remove),
  ];
}

// Key and data

const DELETE_ALL = 'Delete everything';

async function switchKey(key) {
  await call('GET', '/v1/account', undefined, {}, key);
  useKey(key);
  await begin();
}

function drawKeys() {
  // Asks again, since it may be about other keys now.
  $('delete-all').textContent = DELETE_ALL;
  $('key').value = apiKey ?? '';
  $('has-key').hidden = !apiKey;
  $('no-key').hidden = Boolean(apiKey);
  $('delete').hidden = !apiKey && oldKeys.length === 0;
  $('forgetful').hidden = !(forgetful && apiKey);
  if (forgetful && apiKey) $('key-details').open = true;
  $('has-old-keys').hidden = oldKeys.length === 0;
  $('old-keys').replaceChildren(
    ...oldKeys.map((key) => {
      const input = el('input', { type: 'text', readOnly: true, value: key });
      input.setAttribute('aria-label', 'Earlier key');
      const use = el('button', { type: 'button', className: 'quiet', textContent: 'Switch to it' });
      use.onclick = () => run(use, () => switchKey(key));
      return el('div', { className: 'key' }, input, use);
    }),
  );
}

$('copy-key').onclick = () => run($('copy-key'), () => navigator.clipboard.writeText(apiKey));
$('key-form').onsubmit = (event) => {
  event.preventDefault();
  run($('use-key'), async () => {
    await switchKey($('other-key').value.trim());
    $('other-key').value = '';
  });
};
$('delete-all').onclick = () => {
  if ($('delete-all').textContent === DELETE_ALL) {
    const others = oldKeys.length > 0 ? ', also of your earlier keys' : '';
    $('delete-all').textContent = `Really delete all videos, credits and the key${others}?`;
    return;
  }
  run($('delete-all'), async () => {
    try {
      for (const key of [apiKey, ...oldKeys].filter(Boolean)) {
        await call('DELETE', '/v1/account', undefined, {}, key).catch((error) => {
          // Deleted before.
          if (error.code !== 'unauthorized') throw error;
        });
        dropKey(key);
      }
      songNames = {};
      write('songs', null);
    } finally {
      await begin();
    }
  });
};

// Page

function showFile() {
  const [file] = $('file').files;
  show('');
  try {
    if (offer && file) checkSize(file);
  } catch (error) {
    $('file').value = '';
    show(error.message);
  }
  $('file-name').textContent = $('file').files[0]?.name ?? 'Choose a song, or drop it here';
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

/** The provider tells us about a payment on its own, which can take a few seconds. */
async function welcomeBack() {
  if (!new URLSearchParams(location.search).has('paid')) return;
  history.replaceState(null, '', '/');
  $('paid').hidden = false;
  const before = account.credits;
  for (const wait of [2, 3, 5, 10, 20]) {
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    await showAccount().catch(() => {});
    if (account.credits !== before) return;
  }
}

let begins = 0;
/** Shows what belongs to the current key, or what a new one would get. */
async function begin() {
  const turn = ++begins;
  drawKeys();
  $('videos').replaceChildren();
  $('made').hidden = true;
  await showAccount();
  if (!apiKey) return;
  const { renders } = await call('GET', '/v1/renders');
  if (turn !== begins) return;
  for (const render of renders) {
    if (render.status !== 'done' || render.videoUrl) addVideo(render, false);
  }
}

// Another tab made an account, or switched to another key.
addEventListener('storage', () => {
  const before = apiKey;
  recall();
  if (apiKey === before) return drawKeys();
  uploaded = null;
  begin().catch((error) => show(error.message));
});
$('file').onchange = showFile;

// Anywhere on the page, since the browser would open a file that misses the box.
const dragsFile = ({ dataTransfer }) => dataTransfer?.types.includes('Files');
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

function showSample(chosen) {
  sample = chosen;
  samplePresets.splice(0, Infinity, ...chosen.presets);
  const video = $('sample');
  const playing = !video.paused;
  video.poster = `/samples/${chosen.id}.jpg`;
  video.src = `/samples/${chosen.id}.mp4`;
  if (playing) video.play().catch(() => {});
  for (const button of $('sample-names').children) {
    button.setAttribute('aria-pressed', button.value === chosen.id);
  }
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
  const response = await fetch('/samples/index.json').catch(() => null);
  if (!response?.ok) return;
  const { by, samples } = await response.json();
  if (samples.length === 0) return;
  $('sample-names').replaceChildren(
    ...samples.map((one) => {
      const button = el('button', { type: 'button', value: one.id, textContent: one.title });
      button.onclick = () => showSample(one);
      return button;
    }),
  );
  const artist = by.url ? el('a', { href: by.url, textContent: by.name }) : by.name;
  $('sample-credit').replaceChildren('Music by ', artist, '. ');
  const video = el('video', { id: 'sample', controls: true, playsInline: true, preload: 'none' });
  $('sample-player').replaceChildren(video);
  showSample(samples[0]);
  follow(video, samplePresets);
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
for (const input of document.querySelectorAll('[name="quality"]')) {
  input.onchange = () => drawPrices();
}
$('form').onsubmit = (event) => {
  event.preventDefault();
  run($('submit'), submit);
};
run($('submit'), () => Promise.all([showCategories(), begin()])).then(welcomeBack);
