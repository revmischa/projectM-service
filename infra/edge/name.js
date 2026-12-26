// Runs at CloudFront before a part of a video goes out. The link says what the file is called, and whether it is to be
// saved. CloudFront has checked its signature by now, which covers that. S3 is never asked for the name, since CloudFront
// takes it out of what it passes on to S3.

// biome-ignore lint/correctness/noUnusedVariables: CloudFront calls it
function handler(event) {
  const response = event.response;
  const asked = event.request.querystring['response-content-disposition'];
  let name = asked ? asked.value : '';
  // AWS doesn't say whether this is still encoded. Anything but ASCII could make the decoding fail.
  if (/^(?:[^%]|%[0-7][0-9A-Fa-f])*$/.test(name)) name = decodeURIComponent(name);
  // Exactly what `dispositionOf` in `src/storage/storage.ts` makes.
  if (/^(?:inline|attachment); filename="[ !#-[\]-~]+"$/.test(name)) {
    response.headers['content-disposition'] = { value: name };
  }
  return response;
}
