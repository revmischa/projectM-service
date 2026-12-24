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

// API

let apiKey = localStorage.getItem('apiKey');

/** The key is the only way to someone's videos and credits, so an old one is never thrown away. */
function useKey(key) {
  if (apiKey && apiKey !== key) {
    const old = JSON.parse(localStorage.getItem('oldKeys') ?? '[]');
    localStorage.setItem('oldKeys', JSON.stringify([...old, apiKey]));
  }
  apiKey = key;
  localStorage.setItem('apiKey', key);
}

async function call(method, path, body, headers = {}, key = apiKey) {
  const response = await fetch(path, {
    method,
    headers: {
      ...headers,
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (response.status === 204) return null;
  const answer = await response.json();
  if (response.ok) return answer;
  throw Object.assign(new Error(answer.error.message), { code: answer.error.code });
}

async function signUp() {
  const created = await call('POST', '/v1/accounts');
  useKey(created.apiKey);
  return created.account;
}

async function signIn() {
  if (!apiKey) return signUp();
  try {
    return await call('GET', '/v1/account');
  } catch (error) {
    if (error.code !== 'unauthorized') throw error;
    // Could be our mistake, so don't replace the key without asking.
    const start = el('button', { type: 'button', textContent: 'Start with a new key' });
    start.onclick = () =>
      run(start, async () => {
        await signUp();
        location.reload();
      });
    $('account').replaceChildren(start);
    throw new Error('We do not know the key in this browser. Try again later, or start over');
  }
}

async function showAccount(account) {
  const { credits, creditsOwed, creditsForSale, freeRendersLeft } =
    account ?? (await call('GET', '/v1/account'));
  $('key').value = apiKey;
  const buy = el('button', { type: 'button', className: 'quiet', textContent: 'Buy credits' });
  buy.onclick = () => run(buy, buyCredits);
  $('account').replaceChildren(
    `Free videos left today: ${freeRendersLeft}. Credits: ${credits}${creditsOwed ? `, owed: ${creditsOwed}` : ''} `,
    ...(creditsForSale ? [buy] : []),
  );
}

async function buyCredits() {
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
    { type: 'button', className: 'preset', title: `Add ${preset.name}` },
    image,
    el('span', { className: 'name', textContent: preset.name }),
  );
  card.onclick = () => {
    picked.push(preset);
    drawPicked();
  };
  return card;
}

async function loadPresets(offset) {
  const search = ++searches;
  const query = new URLSearchParams({ search: $('search').value, offset, limit: PAGE });
  const { total, presets } = await call('GET', `/v1/presets?${query}`);
  // A slower answer to an older search must not replace this one.
  if (search !== searches) return;
  if (offset === 0) $('presets').replaceChildren();
  $('presets').append(...presets.map(presetCard));
  shownPresets = offset + presets.length;
  $('more').hidden = shownPresets >= total;
  if (total === 0) $('presets').append(el('p', { className: 'hint', textContent: 'No matches.' }));
}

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

const songNames = JSON.parse(localStorage.getItem('songs') ?? '{}');

/** Uploads with progress, which fetch can't report. */
function put(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', url);
    request.upload.onprogress = ({ loaded, total }) => onProgress(loaded / total);
    request.onload = () => {
      if (request.status < 300) resolve();
      else reject(new Error('The upload was refused. Is the file too big?'));
    };
    request.onerror = () => reject(new Error('The upload failed. Check your connection'));
    request.send(file);
  });
}

async function submit() {
  const [file] = $('file').files;
  if (!file) throw new Error('Choose a song first');
  const presets = selection();
  const button = $('submit');
  const label = button.textContent;
  try {
    const upload = await call('POST', '/v1/uploads');
    await put(upload.url, file, (share) => {
      button.textContent = `Uploading, ${Math.round(share * 100)}%`;
    });
    songNames[upload.id] = file.name;
    localStorage.setItem('songs', JSON.stringify(songNames));
    await start('/v1/renders', {
      uploadId: upload.id,
      quality: checked('quality')[0],
      presetSeconds: Number($('seconds').value),
      presets,
    });
  } finally {
    button.textContent = label;
  }
}

async function start(path, body) {
  const render = await call('POST', path, body, { 'idempotency-key': crypto.randomUUID() });
  addVideo(render, true);
  await showAccount();
}

// Videos

const clock = (seconds) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

function statusText({ status, queuePosition, error, videoUrl, expiresAt }) {
  if (status === 'queued') return queuePosition ? `${queuePosition} ahead in line` : 'Up next';
  if (status === 'rendering') return 'Rendering. This takes about as long as the song';
  if (status === 'failed') return error.message;
  return videoUrl ? `Kept until ${new Date(expiresAt).toLocaleString()}` : 'Deleted';
}

function addVideo(render, first) {
  const card = el('article', { className: 'video' });
  if (first) $('videos').prepend(card);
  else $('videos').append(card);
  $('made').hidden = false;
  drawVideo(card, render);
}

function drawVideo(card, render) {
  const name = songNames[render.uploadId] ?? 'Song';
  const working = render.status === 'queued' || render.status === 'rendering';
  card.replaceChildren(
    el('h3', { textContent: `${name}, ${render.quality}` }),
    el('p', { className: 'hint', textContent: statusText(render) }),
    ...(working ? [el('progress')] : []),
    ...(render.status === 'queued' ? [cancelButton(render)] : []),
    ...(render.videoUrl ? finished(card, render) : []),
  );
  if (render.status === 'failed') card.append(retryButton(render, 'Try other visuals', () => ({})));
  if (working) setTimeout(() => poll(card, render), FIRST_POLL_MS);
}

async function poll(card, render) {
  try {
    drawVideo(card, await call('GET', `/v1/renders/${render.id}`));
    if (!card.querySelector('progress')) await showAccount();
  } catch {
    // Probably a dropped connection. Keep trying, but slower.
    setTimeout(() => poll(card, render), FIRST_POLL_MS * 5);
  }
}

function cancelButton(render) {
  const button = el('button', { type: 'button', className: 'quiet', textContent: 'Cancel' });
  // The next poll shows that it was canceled.
  button.onclick = () => run(button, () => call('DELETE', `/v1/renders/${render.id}`));
  return button;
}

function retryButton(render, textContent, choose) {
  const button = el('button', { type: 'button', textContent });
  button.onclick = () => run(button, () => start(`/v1/renders/${render.id}/retry`, choose()));
  return button;
}

function finished(card, render) {
  const video = el('video', { src: render.videoUrl, controls: true, preload: 'metadata' });
  follow(video, render.presets);
  const rows = render.presets.map((preset) => {
    const keep = el('input', { type: 'checkbox', checked: true });
    keep.setAttribute('aria-label', `Keep ${preset.name}`);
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
  const retry = retryButton(render, 'Replace all visuals', choose);
  for (const { keep } of rows) {
    keep.onchange = () => {
      retry.textContent = choose().drop ? 'Replace the unticked ones' : 'Replace all visuals';
    };
  }

  const better = Object.entries({ '1080p': '1080p, 1 credit', '4k': '4K, 3 credits' })
    .filter(([quality]) => render.quality !== '4k' && quality !== render.quality)
    .map(([quality, textContent]) => {
      const button = el('button', { type: 'button', className: 'quiet', textContent });
      button.title = 'Looks alike, but not identical';
      const body = {
        ...{ uploadId: render.uploadId, quality, presetSeconds: render.presetSeconds },
        presets: { mode: 'list', ids: render.presets.map(({ id }) => id) },
      };
      button.onclick = () => run(button, () => start('/v1/renders', body));
      return button;
    });

  const remove = el('button', { type: 'button', className: 'quiet', textContent: 'Delete' });
  remove.onclick = () =>
    run(remove, async () => {
      await call('DELETE', `/v1/renders/${render.id}`);
      card.remove();
      $('made').hidden = $('videos').children.length === 0;
    });
  const download = el('a', { href: render.videoUrl, download: '', textContent: 'Download' });
  return [
    video,
    el('p', {}, download),
    el('p', { className: 'hint', textContent: 'Untick what you want replaced:' }),
    el('ol', { className: 'shown' }, ...rows.map(({ row }) => row)),
    el('div', { className: 'actions' }, retry, ...better, remove),
  ];
}

// Key and data

$('copy-key').onclick = () => run($('copy-key'), () => navigator.clipboard.writeText(apiKey));
$('key-form').onsubmit = (event) => {
  event.preventDefault();
  run($('use-key'), async () => {
    const key = $('other-key').value.trim();
    await call('GET', '/v1/account', undefined, {}, key);
    useKey(key);
    location.reload();
  });
};
$('delete-all').onclick = () => {
  if ($('delete-all').textContent === 'Delete everything') {
    $('delete-all').textContent = 'Really delete all videos, credits and the key?';
    return;
  }
  run($('delete-all'), async () => {
    await call('DELETE', '/v1/account');
    localStorage.removeItem('apiKey');
    localStorage.removeItem('songs');
    location.reload();
  });
};

// Page

function showFile() {
  $('file-name').textContent = $('file').files[0]?.name ?? 'Choose a song, or drop it here';
}

async function begin() {
  const account = await signIn();
  await showAccount(account);
  const [{ categories }, { renders }] = await Promise.all([
    call('GET', '/v1/preset-categories'),
    call('GET', '/v1/renders'),
  ]);
  $('categories').append(
    ...categories.map(({ name }) =>
      el('label', {}, el('input', { type: 'checkbox', name: 'category', value: name }), ` ${name}`),
    ),
  );
  for (const render of renders) {
    if (render.status !== 'done' || render.videoUrl) addVideo(render, false);
  }
}

$('file').onchange = showFile;
$('drop').ondragover = (event) => {
  event.preventDefault();
  $('drop').classList.add('over');
  reveal(true);
};
const dragEnded = () => {
  $('drop').classList.remove('over');
  reveal(false);
};
$('drop').ondragleave = dragEnded;
$('drop').ondrop = (event) => {
  event.preventDefault();
  dragEnded();
  if (event.dataTransfer.files.length > 0) $('file').files = event.dataTransfer.files;
  showFile();
};
for (const input of document.querySelectorAll('[name="mode"]')) {
  input.onchange = () => {
    const own = checked('mode')[0] === 'list';
    $('picker').hidden = !own;
    $('random').hidden = own;
    if (own && shownPresets === 0) run($('more'), () => loadPresets(0));
  };
}
let typing;
$('search').oninput = () => {
  clearTimeout(typing);
  typing = setTimeout(() => run($('more'), () => loadPresets(0)), 250);
};
$('search').onkeydown = (event) => {
  if (event.key === 'Enter') event.preventDefault();
};
$('more').onclick = () => run($('more'), () => loadPresets(shownPresets));
$('form').onsubmit = (event) => {
  event.preventDefault();
  run($('submit'), submit);
};
run($('submit'), begin);
