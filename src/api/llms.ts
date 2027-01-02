import { CREDIT_PACK } from '../payments/payments.ts';
import type { Quality } from '../render/spec.ts';
import { LINK_MS, type RenderService, UPLOAD_LINK_MS } from '../service/service.ts';
import {
  creditCost,
  FREE,
  FREE_RENDERS_PER_DAY,
  MAX_UPLOAD_BYTES,
  PAID,
} from '../service/tiers.ts';
import { COPIES_PER_DAY } from './downloads.ts';

const minutes = (seconds: number) => `${seconds / 60} minutes`;
const credits = (count: number) => `${count} credit${count === 1 ? '' : 's'}`;
const cost = (quality: Quality, fps: 30 | 60) => credits(creditCost({ quality, fps }));
const linkTime = minutes(LINK_MS / 1000);

const checkout = `- \`POST /v1/checkout\` returns a page where a person can buy ${CREDIT_PACK.credits} credits for $${CREDIT_PACK.usdCents / 100}. Ask before buying.`;
const notForSale =
  '- Credits are not for sale at the moment. `GET /v1/account` says how many you have.';

export const llmsTxt = ({ creditsForSale }: Pick<RenderService, 'creditsForSale'>) => `# Trackmelt

> Turns an audio file into a projectM (Milkdrop) music visualization video, as MP4.

The full API is described in [/openapi.json](/openapi.json). The same things are available as MCP
tools at \`/mcp\` (streamable HTTP, same bearer token).

Send JSON with \`Content-Type: application/json\`. Anything we don't know in it is an error.

## Make a video

1. \`POST /v1/accounts\` returns \`apiKey\`. Keep it, and send it as \`Authorization: Bearer <key>\`.
   To use the credits of a person's own account, ask them for a key. They can create one at the bottom of the website.
2. \`POST /v1/uploads\` with \`{"bytes": 5242880}\`, the exact size of the audio file, returns \`id\` and
   \`url\`. \`PUT\` the file to \`url\` as the raw body.
   Send that size as \`Content-Length\`, as most tools do by themselves, and not in chunks.
   Up to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB, any common format. The link works for ${minutes(UPLOAD_LINK_MS / 1000)}. An upload that
   has started by then may take longer.
3. \`POST /v1/renders\` with \`{"uploadId": "..."}\` returns a render.
4. \`GET /v1/renders/{id}\` every 5 seconds until \`status\` is \`done\` or \`failed\`. \`secondsLeft\` is a
   guess at how long that takes, or null while we don't render anything. Then download \`videoUrl\`, following redirects. That link works for
   ${linkTime}. Get the render again for a new one.

Send an \`Idempotency-Key\` header when starting a render, so that repeating a request that timed out
doesn't make or charge for a second one. Use a new key for every new request.

## Choose presets

A preset is one visual style. Results vary a lot, so expect to try a few times.

- Random is the default. Narrow it down with
  \`"presets": {"mode": "random", "filter": {"categories": ["Fractal"], "search": "geiss"}}\`.
- For specific ones use \`"presets": {"mode": "list", "ids": ["..."]}\`, from \`GET /v1/presets\`.
  Add \`seed\` with any number to list them shuffled.
- A finished render lists its presets and when each starts. To replace some and keep the rest,
  \`POST /v1/renders/{id}/retry\` with \`{"drop": ["<id>"]}\` or \`{"keep": ["<id>"]}\`.
- To get a result you like in higher quality, start a render with the same upload, the same
  \`presetSeconds\`, \`reaction\` and \`transitionSeconds\`, and its preset ids as a list. It looks alike but not
  identical.
- If the visuals seem to ignore the drums, try \`"reaction": "strong"\`. For hard cuts between presets,
  \`"transitionSeconds": 0\`.

## Delete things

- \`DELETE /v1/renders/{id}\` deletes a video, or cancels it while it is \`queued\` and returns the credits.
- \`DELETE /v1/uploads/{id}\` deletes the uploaded file. Otherwise that happens after three days.
- \`DELETE /v1/account\` deletes everything, including the key. Ask before doing this. If the account has a
  sign-in, only its owner can do it, on the website.

## Limits

- Free: 720p at 30 fps, up to ${minutes(FREE.maxDurationSeconds)}, ${FREE_RENDERS_PER_DAY} a day.
- With credits: 720p at 60 fps for ${cost('720p', 60)}, 1080p for ${cost('1080p', 30)}, 4k for ${cost('4k', 30)}, each
  up to ${minutes(PAID.maxDurationSeconds)}. Failed renders are refunded.
- Not every quality is on offer all the time. The \`prices\` in \`GET /v1/offer\` list those that are,
  how long a song can be for each and for how many days the video is kept. 4k may be at 30 fps only, shorter, and a few a day
  for everybody together.
${creditsForSale ? checkout : notForSale}
- A video can be downloaded ${COPIES_PER_DAY} times a day. All downloads together have a daily limit too, so keep
  the file instead of fetching it again.
- Errors look like \`{"error": {"code": "...", "message": "..."}}\`. The message says what to do.
`;
