// Runs at CloudFront before its cache. `infra/edge.ts` puts RELEASE and HEADERS in front of it.
// Finds the file of the current release for an address, so a new release shows up at once and needs
// no emptying of the cache.

// The longest id that the name starts with, since `a-b.mp3` can be of `a-b` or a part of `a`.
function songOf(name) {
  let found = '';
  for (const id in RELEASE.samples) {
    const isStart = name.startsWith(`${id}-`) || name.startsWith(`${id}.`);
    if (isStart && id.length > found.length) found = id;
  }
  return found;
}

function fileFor(uri) {
  const path = uri === '/' ? '/index.html' : uri;
  if (/^\/(?:samples|backdrop)\/index\.json$/.test(path)) return `/lists/${RELEASE.lists}${path}`;
  if (RELEASE.files.includes(path)) return `/page/${RELEASE.page}${path}`;
  const preset = /^\/v1\/presets\/([0-9a-f]{12}\/source\.milk)$/.exec(path);
  if (preset) return `/presets/${RELEASE.presets}/${preset[1]}`;
  const loop = /^\/backdrop\/([0-9a-f]{12}\.(?:jpg|mp4|milk))$/.exec(path);
  if (loop) return `/backdrop/${RELEASE.backdrop}/${loop[1]}`;
  const sample = /^\/samples\/([\w-]+\.(?:m3u8|mp4|mp3|jpg))$/.exec(path);
  const song = sample && songOf(sample[1]);
  return song ? `/samples/${song}/${RELEASE.samples[song]}/${sample[1]}` : null;
}

function answer(statusCode, statusDescription, headers, data) {
  for (const name in HEADERS) headers[name] = { value: HEADERS[name] };
  return { statusCode, statusDescription, headers, body: { encoding: 'text', data } };
}

// biome-ignore lint/correctness/noUnusedVariables: CloudFront calls it
function handler({ request }) {
  const host = request.headers.host ? request.headers.host.value : '';
  if (host.startsWith('www.')) {
    const location = { value: `https://${host.slice(4)}${request.uri}` };
    return answer(301, 'Moved Permanently', { location }, '');
  }
  const file = fileFor(request.uri);
  if (!file) {
    const headers = {
      'content-type': { value: 'text/html; charset=utf-8' },
      'cache-control': { value: 'no-cache' },
    };
    return answer(404, 'Not Found', headers, NOT_FOUND);
  }
  request.uri = file;
  return request;
}
