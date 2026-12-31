// Runs at CloudFront before it asks the bucket for customers. A signed link is good for any method, so this only lets
// a link to a video be read, and a link for an upload be used to send a file of the size that was signed.
//
// Nothing here is decoded or tidied up. The firewall counts by path, so each link has to have only one way to write it.

// A function can't take these out.
const READ_ONLY = ['host', 'content-length', 'via', 'cdn-loop'];

function refuse(statusCode, statusDescription) {
  return { statusCode, statusDescription, headers: { 'cache-control': { value: 'no-store' } } };
}

// biome-ignore lint/correctness/noUnusedVariables: CloudFront calls it
function handler(event) {
  const request = event.request;
  const upload = /^\/videos\/upload\/(upl_[0-9A-Za-z_-]{24})$/.exec(request.uri);
  if (!upload) {
    const isRead = request.method === 'GET' || request.method === 'HEAD';
    return isRead ? request : refuse(405, 'Method Not Allowed');
  }
  if (request.method !== 'PUT') return refuse(405, 'Method Not Allowed');
  const signed = request.querystring.bytes;
  const sent = request.headers['content-length'];
  if (!sent || sent.multiValue || request.headers['transfer-encoding']) {
    return refuse(411, 'Length Required');
  }
  if (!signed || signed.multiValue || signed.value !== sent.value) return refuse(403, 'Forbidden');
  // With some headers, S3 would refuse the file, and charge for that. It needs none of them.
  for (const name in request.headers) {
    if (!READ_ONLY.includes(name)) delete request.headers[name];
  }
  request.uri = `/uploads/${upload[1]}`;
  return request;
}
