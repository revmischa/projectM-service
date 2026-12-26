// Runs at CloudFront before a part of a video goes out. The link says what the file is called, and was signed with
// that. S3 can't be asked to say it, since CloudFront takes this out of the question.

// biome-ignore lint/correctness/noUnusedVariables: CloudFront calls it
function handler(event) {
  const response = event.response;
  const asked = event.request.querystring['response-content-disposition'];
  const name = asked ? decodeURIComponent(asked.value) : '';
  if (/^(?:inline|attachment); filename="[\w.-]+"$/.test(name)) {
    response.headers['content-disposition'] = { value: name };
  }
  return response;
}
