// Runs at CloudFront before its cache. `infra/edge.ts` puts the constants in front of it.
// Finds the file of the current release for an address, so a new release shows up at once and needs
// no emptying of the cache. It knows every address there is, so nothing else gets to S3. The only
// exception is visuals: it knows how their ids start, or nothing if the release has all of them.
//
// Only what runtime 2.0 lists can be in here, which is less than the linter suggests:
// https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-javascript-runtime-20.html

function sampleFor(name) {
  for (const song in RELEASE.samples) {
    const version = RELEASE.samples[song].version;
    const video = RELEASE.samples[song].video;
    const isStream = name.startsWith(video) && RELEASE.streams.includes(name.slice(video.length));
    if (isStream || name === `${song}.jpg` || name === `${song}.mp3`) {
      return `/samples/${song}/${version}/${name}`;
    }
  }
  return null;
}

function fileFor(uri) {
  const path = uri === '/' ? '/index.html' : uri;
  if (path === '/samples/index.json' || path === '/backdrop/index.json') {
    return `/lists/${RELEASE.lists}${path}`;
  }
  if (RELEASE.files.includes(path)) return `/page/${RELEASE.page}${path}`;
  // With /v1 in front, for pages that were opened before the address changed.
  const preset = /^(?:\/v1)?\/presets\/([0-9a-f]{12})\/(source\.milk|thumbnail\.jpg)$/.exec(path);
  if (preset && RELEASE.sources.includes(preset[1].slice(0, SOURCE_ID_LENGTH))) {
    return `/presets/${RELEASE.presets}/${preset[1]}/${preset[2]}`;
  }
  const loop = /^\/backdrop\/([0-9a-f]{12})\.(?:jpg|mp4|milk)$/.exec(path);
  if (loop && RELEASE.loops.includes(loop[1])) {
    return `/backdrop/${RELEASE.backdrop}${path.slice('/backdrop'.length)}`;
  }
  return path.startsWith('/samples/') ? sampleFor(path.slice('/samples/'.length)) : null;
}

function answer(statusCode, statusDescription, headers, data) {
  for (const name in HEADERS) headers[name] = { value: HEADERS[name] };
  return { statusCode, statusDescription, headers, body: { encoding: 'text', data } };
}

function text(type) {
  return {
    'content-type': { value: `${type}; charset=utf-8` },
    'cache-control': { value: 'no-cache' },
  };
}

// biome-ignore lint/correctness/noUnusedVariables: CloudFront calls it
function handler(event) {
  const request = event.request;
  const host = request.headers.host ? request.headers.host.value : '';
  if (host.startsWith('www.')) {
    const location = { value: `https://${host.slice(4)}${request.uri}` };
    return answer(301, 'Moved Permanently', { location }, '');
  }
  if (request.uri === '/release') return answer(200, 'OK', text('text/plain'), RELEASE.id);
  const file = fileFor(request.uri);
  if (!file) return answer(404, 'Not Found', text('text/html'), NOT_FOUND);
  request.uri = file;
  return request;
}
