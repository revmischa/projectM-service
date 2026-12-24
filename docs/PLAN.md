# Plan

A web service that turns an audio file into a projectM video. 720p is free, higher quality costs
money. People can choose, filter and retry presets, and everything the website does is also an API
that agents can use.

What exists so far is marked under [Phases](#phases).

## Architecture

```
browser / agent ──► API and website ──► job queue (SQLite) ──► worker ──► renderer
                          │                                      │      (sandboxed container,
                          └────── uploads and videos ────────────┘       CPU or GPU)
```

- **API and website**: one Node process. Accounts, uploads, jobs, credits, preset catalog.
- **Worker**: takes a job, runs the render, checks the result, stores the video. It runs inside the
  API process locally and can be split off.
- **Renderer**: a container with only media tools in it. It gets one audio file and a directory of
  presets, and returns a file. It never sees credentials or other people's data.

Storage, payments and the renderer's sandbox are interfaces, so all of it runs on a laptop with
Docker and no accounts anywhere.

### Why not the 2024 design

A Lambda function rendered on the CPU, inside the request. A function has at most 10 GB of memory,
about 6 vCPUs, and 15 minutes. By the measurements below, a 4 minute song needs about 10 minutes
there at 1080p, and 4K doesn't fit at all. It also had no GPU.

## Where to render

### Measurements

A 12 second clip with 5 presets, whole job from container start to finished file, on a Ryzen 9
5900X and a GeForce RTX 3070 Ti. CPU runs use software OpenGL and x264. GPU runs use OpenGL and
NVENC, with 4 CPU threads.

|         | CPU, 8 threads | CPU, 16 threads | GPU, 4 threads |
| ------- | -------------- | --------------- | -------------- |
| 720p30  | 12.0 s         |                 | 6.3 s          |
| 1080p30 | 21.9 s         |                 | 7.3 s          |
| 1080p60 |                |                 | 9.7 s          |
| 4K30    |                | 47.5 s          | 12.4 s         |
| 4K60    |                |                 | 20.4 s         |

So a GPU does help: 3 times faster at 1080p with half the CPU, and close to 4 times at 4K with a
quarter of it. About 5 seconds of each GPU run is startup and shader compilation, so longer songs do
better than this. A 60 second song at 720p on 8 threads took 46.5 seconds.

### Estimated cost of a 4 minute song

The clip times above, times 20, at on-demand prices in us-east-1 on 2026-12-22. These are estimates:
cloud CPUs and GPUs differ from the desktop they were measured on. The L4 in a g6 has not been
measured. Not included are the service's management fee, around 10%, and starting an instance, which
adds a few minutes (up to about $0.05) to the first job after a quiet period.

|         | CPU                            | GPU (g6.xlarge, $0.805/h) |
| ------- | ------------------------------ | ------------------------- |
| 720p30  | $0.027 (c7a.2xlarge, $0.411/h) | $0.028                    |
| 1080p30 | $0.050 (c7a.2xlarge)           | $0.033                    |
| 1080p60 |                                | $0.043                    |
| 4K30    | $0.19 (c7i.4xlarge, $0.714/h)  | $0.055                    |
| 4K60    |                                | $0.091                    |

**Downloads can cost more than rendering.** The 4K30 clip was 46 MB, so a song is about 900 MB, and
S3 charges roughly $0.09 per GB sent out. Cloudflare R2 speaks the S3 API and doesn't charge for
that, so videos should live there.

### Options

|                                        | GPU                          | Scales to zero              | Job limit          | Verdict                              |
| -------------------------------------- | ---------------------------- | --------------------------- | ------------------ | ------------------------------------ |
| Lambda                                 | no                           | yes                         | 15 min             | Too small for 4K, dearest per render |
| Lambda MicroVMs                        | no                           | yes                         | 8 h                | Good isolation, but ARM and CPU only |
| Lambda Managed Instances               | yes, G-series since Nov 2026 | no, keeps a minimum running | reported as 90 min | Bills an idle GPU                    |
| Fargate                                | no                           | yes                         | none               | Fine fallback for 720p               |
| **AWS Batch on ECS Managed Instances** | yes                          | yes                         | none               | **Use this**                         |
| One GPU box from a cheaper host        | yes                          | no                          | none               | Cheapest if it stays busy            |

Batch on ECS Managed Instances has a queue, retries, Spot, GPU instances and no charge while idle,
and runs the same container image. A lone job after a quiet period waits a few minutes for an
instance. If that turns out to annoy people, 720p can go to Fargate.

Sources: [Batch on ECS Managed Instances](https://docs.aws.amazon.com/batch/latest/userguide/ecs-managed-instances-compute-environments.html),
[Lambda Managed Instances](https://docs.aws.amazon.com/lambda/latest/dg/lambda-managed-instances.html),
[GPUs on Lambda](https://www.infoq.com/news/2026/11/aws-lambda-gpu-managed-instances/),
[Lambda MicroVMs](https://www.theregister.com/devops/2026/06/23/aws-debuts-lambda-microvms-with-up-to-8-hours-runtime/5260035),
[R2 pricing](https://developers.cloudflare.com/r2/pricing/).

### Everything else

The API runs as one small always-on container with SQLite on a disk that is backed up continuously.
That is around $10 a month, and it is the same code that runs locally. It handles far more traffic
than the render queue will. Jobs go through a store interface, so moving to a bigger database later
doesn't touch the API.

Infrastructure as code comes with the deployment phase. SST is the first choice because it covers
AWS and Cloudflare in TypeScript. Check then that it can express Batch on Managed Instances, and use
Alchemy or Pulumi directly if not.

## Tiers

|             | Free         | Paid                      |
| ----------- | ------------ | ------------------------- |
| Quality     | 720p, 30 fps | 1080p or 4K, 30 or 60 fps |
| Length      | 6 minutes    | 20 minutes                |
| Renders     | 3 a day      | by credit                 |
| Videos kept | 3 days       | 30 days                   |

Suggested prices, to be decided: 1 credit for 1080p, 3 for 4K, and $5 for 5 credits. Card fees have
a fixed part of around 30 cents, so selling single $1 renders would lose a third of the money.
Credits avoid that and are easy for agents to budget. A 4K render at $3 costs well under $0.20 to
make. A failed render gives the credits back.

## Presets, filters and retries

What people get is hard to predict, so the design makes trying cheap:

- **Random** picks from the catalog, optionally limited by category or search words. The service
  chooses the sequence, not projectM, and stores the ids with the render.
- **Specific** takes a list of preset ids, shown in that order and repeated if the song is longer.
- **Retry** makes a new render from the same upload. It can keep the presets someone liked, drop the
  ones they didn't, and fills the gaps with new ones.
- **Same again, better** renders a stored sequence at a higher quality. The intended path is to try
  things for free at 720p, then pay for the one that worked.
- A render that comes out black, white or frozen is retried automatically with other presets.
- Presets that never look right are screened out ahead of time, see the README.

One limit: projectM picks colors and transition styles at random and has no seed for them. The same
sequence looks alike but not identical. Fixing that means adding a seed option to projectM, which is
worth proposing upstream before charging for "same again, better".

## API

JSON over HTTPS, described by an OpenAPI document that is generated from the validation schemas, so
the two can't drift apart.

|                               |                                                            |
| ----------------------------- | ---------------------------------------------------------- |
| `POST /v1/accounts`           | Create an account, returns an API key                      |
| `GET /v1/account`             | Credits and what is left of today's free renders           |
| `POST /v1/uploads`            | Returns a URL to `PUT` the audio to                        |
| `POST /v1/renders`            | Start a render. `402` says what it costs and where to pay  |
| `GET /v1/renders/{id}`        | Status, progress, the presets used, a video link when done |
| `POST /v1/renders/{id}/retry` | New render with some presets kept or dropped               |
| `DELETE /v1/renders/{id}`     | Delete the video now                                       |
| `GET /v1/presets`             | Search and filter                                          |
| `POST /v1/checkout`           | Buy credits, returns a payment page                        |

For agents:

- `/openapi.json` and `/llms.txt` describe the service.
- An MCP server offers the same operations as tools.
- Errors have a stable `code`, a sentence that says what to do, and the limit that was hit.
- `Idempotency-Key` makes it safe to repeat a request that timed out.
- Paying needs a person once, to buy credits. After that an agent can spend them.

## Website

One page, no framework, talking to the same API:

1. Drop an audio file.
2. Choose random (with categories) or pick presets from a grid of thumbnails.
3. Choose quality. The price shows on the button.
4. Watch progress, then the video, with the list of presets and when each one starts. Keep or drop
   each, then retry, or render the same thing in 4K.

## Abuse and safety

- **Uploads are hostile.** They are only opened in a container without network, credentials or
  capabilities, with memory, process and time limits. Size is checked while uploading, length after
  decoding. The service never fetches URLs that users give it.
- **In the cloud**, a Batch job can't start containers of its own. There, one container downloads,
  the next renders, and a third uploads. The job gets no AWS role, only signed URLs for its own two
  files, and its network only reaches storage.
- **Free renders** are limited per account and per IP address, with one at a time per account and a
  cap on the queue. Accounts are free to make, so before launch creating one needs a Turnstile check.
- **Links** to videos are signed and expire. Ids are random and can't be guessed.

## Copyright

- **Music.** People will upload songs they don't own. Uploads are deleted after three days, videos
  are private links and there is no public gallery. The terms should make the uploader responsible.
  Taking part in the DMCA safe harbor needs a registered agent and a takedown address.
- **Presets.** The pack has around 9,800 presets by hundreds of authors and no formal license. Its
  [LICENSE.md](https://github.com/projectM-visualizer/presets-cream-of-the-crop/blob/master/LICENSE.md)
  says each author theoretically holds full copyright, and assumes public domain because the presets
  have been shared freely for decades. Selling renders made with them is a risk that a lawyer should
  look at. Adding an id to `presets/removed.json` takes one out. A smaller set with permission from
  its authors would remove the question.
- **Textures** come from the texture pack and are in the same position.
- **Preset names** include profanity and worse. Search results show them, so either filter them or
  show our own titles.
- **Software.** projectM is LGPL and this repo is GPL. Running them as a service is fine. x264 is
  GPL. H.264 has a patent pool, whose terms for a paid service need checking.

## Phases

1. **Base**: checks, tests, CI. Done.
2. **Renderer**: pinned image, sandbox, output checks. Done.
3. **Presets**: catalog, filters, screening. Done.
4. **Service**: API, queue, worker, local storage, OpenAPI, llms.txt. Done.
5. **Payments**: credits and Stripe Checkout, behind an interface with a fake for local use. Done,
   except that a refund or chargeback in Stripe doesn't take the credits back yet.
6. **Website and MCP server.** The website is done.
7. **Deployment**: infrastructure as code, R2, Batch, a staging environment, a check of these cost
   estimates on real instances. Needs accounts and money.
8. **Launch**: domain, terms and privacy pages, takedown address, email sign-in to recover an
   account, alerts and a daily spending limit.

## Decisions for the owner

1. Prices and free limits. The table above is a suggestion.
2. Whether to accept the preset licensing risk, and whether to ask a lawyer first.
3. AWS with R2, or one rented GPU machine to start.
4. Name and domain.
5. A Stripe account, or another seller that handles sales tax.
