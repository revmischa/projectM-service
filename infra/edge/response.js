// Runs at CloudFront before an answer goes out. `infra/edge.ts` puts HEADERS in front of it.
// The files in S3 never change, so CloudFront keeps them. A browser asks again, unless the name
// changes with the content.

function cacheControl(uri) {
  const isVersioned =
    /-[0-9a-f]{10}\.(?:js|css|woff2)$/.test(uri) || /^\/samples\/.*\.(?:m3u8|mp4)$/.test(uri);
  if (isVersioned) return 'public, max-age=31536000, immutable';
  if (/(?:\/|\.html|\.json)$/.test(uri)) return 'no-cache';
  return 'public, max-age=3600';
}

// biome-ignore lint/correctness/noUnusedVariables: CloudFront calls it
function handler({ request, response }) {
  for (const name in HEADERS) response.headers[name] = { value: HEADERS[name] };
  response.headers['cache-control'] = { value: cacheControl(request.uri) };
  return response;
}
