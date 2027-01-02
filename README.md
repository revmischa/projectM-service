# Trackmelt

Upload an audio file, get back a video of [projectM](https://github.com/projectM-visualizer/projectm)
visualizing it. It will run at trackmelt.com, and isn't open yet.

This is being rebuilt from scratch, see [the plan](docs/PLAN.md). The 2024 prototype (a Rust Lambda
deployed with CDK) is in the git history.

## Run the service

Needs Docker, Node 24 and pnpm.

```shell
pnpm install
pnpm renderer:build    # a few minutes the first time
pnpm presets:fetch
PAYMENTS=fake pnpm start
```

Then open http://localhost:8080.

The preset picker shows no pictures until `pnpm presets:screen` has made them, see
[Presets](#presets). Everything else works without.

The website uses the same API as everyone else. `/openapi.json` describes it, and `/llms.txt` is a
short guide for agents. Making a video takes four requests:

```shell
api=http://localhost:8080
key=$(curl -s -X POST $api/v1/accounts | jq -r .apiKey)
auth="Authorization: Bearer $key"

upload=$(curl -s -H "$auth" -H 'content-type: application/json' $api/v1/uploads \
  -d "{\"bytes\": $(wc -c <song.mp3)}")
curl -T song.mp3 "$(jq -r .url <<<"$upload")"

curl -s -H "$auth" -H 'content-type: application/json' $api/v1/renders \
  -d "{\"uploadId\": $(jq .id <<<"$upload"), \"presets\": {\"mode\": \"random\", \"filter\": {\"categories\": [\"Fractal\"]}}}"

curl -s -H "$auth" $api/v1/renders | jq '.renders[0]'   # has videoUrl once it is done
```

Agents can use it over MCP at `/mcp`, with the same key:

```shell
claude mcp add --transport http trackmelt $api/mcp --header "$auth"
```

Everything is stored in `data/`. Settings are environment variables, listed in
[`src/config.ts`](src/config.ts).

### Signing in

Nobody has to sign in to make a video. The website makes an account the first time and remembers it with a
cookie. To get back into it from elsewhere, people save it with a passkey, so there are no passwords or email
addresses. Someone who signs in to an account they already have takes along the videos and bought credits
of the browser they do it in. There is no recovery by email, so the page asks for a second passkey or Google.

Passkeys need HTTPS or localhost, and belong to the host name in `PUBLIC_URL`. The site has to be opened at
that address: anywhere else, it can't change anything. On a plain `http://` address people can still make
videos, and the page says why they can't sign in. Browsers share cookies between all ports of a host then, so
don't run anything there that you don't trust. "Continue with Google" appears once it is
[set up](docs/OPERATIONS.md#signing-in-with-google).

Scripts and agents use API keys, as above. People can also create one for their own account, at the bottom of
the page. Those don't open the account on the website. A key from `POST /v1/accounts` does, until the account
has a sign-in.

### Payments

Credits pay for 1080p, 4K and 60 fps. `PAYMENTS=fake` sells them on a pretend payment page, and by
default nothing is for sale. For Stripe Checkout, use a sandbox and forward its webhooks:

```shell
stripe listen --forward-to localhost:8080/v1/back/webhooks/payments   # prints the webhook secret
PAYMENTS=stripe STRIPE_SECRET_KEY=sk_test_... STRIPE_WEBHOOK_SECRET=whsec_... pnpm start
```

`PAYMENTS=fake` only starts with a `PUBLIC_URL` on localhost.

When deployed, the webhook needs these events:

- `checkout.session.completed` and `checkout.session.async_payment_succeeded`
- `refund.created`, `refund.updated` and `refund.failed`
- `charge.dispute.created`, `charge.dispute.funds_withdrawn`, `charge.dispute.funds_reinstated` and
  `charge.dispute.closed`

A refund or a dispute takes the credits back, and returns them if the refund fails or the dispute is won. If
they were already spent, the account owes them, and the next credits pay for that first. An inquiry changes
nothing unless it becomes a dispute. The events can arrive in any order. The Stripe account may sell other
things too: their refunds and disputes are remembered for 30 days and change nothing.

### Previews

To let people try the paid qualities for free, leave `PAYMENTS` off and set `STARTING_CREDITS`. It doesn't start with
that and `PAYMENTS=stripe`. Don't sell credits on the database of such a preview later either, since the free
ones that were given out are still in there. Start with a new one.

`MAX_QUALITY=1080p` takes 4K off the page and out of the API, for a machine that is too slow for it. Videos that were
ordered before are still made. `MAX_4K_PER_DAY=5` offers it in small portions instead: that many videos a day for everybody
together, of songs up to 5 minutes, at 30 frames per second, and kept for 3 days. Videos in 4K don't go ahead of free ones
in the queue, with or without it.

Always set these as well when it runs on a public address:

- `HOST=0.0.0.0` if a proxy on another machine or in another container has to reach it. By default it only
  listens on 127.0.0.1.
- `PUBLIC_URL`, and `LINK_SECRET` so that links keep working after a restart. Choose the host name for good, since
  passkeys only work on the one they were made for.
- `WORKER_TOKEN` to render on another machine, or a rootless Docker to render on this one. See
  [Rendering on another machine](docs/OPERATIONS.md#rendering-on-another-machine) for both.
- `PROXIES`, how many load balancers and CDNs of ours are in front. The limits per address need it to
  tell people apart, and it is only safe if nobody can go around those proxies. Addresses in
  `X-Forwarded-For` may have a port, which is ignored. See
  [Limits per address](docs/OPERATIONS.md#limits-per-address).
- `MAX_RENDERS_PER_DAY` and `MAX_RENDERS_PER_MONTH` limit everyone's videos together, in any 24 hours and
  in a calendar month in UTC. Rendering one again because it came out black or frozen counts again. Neither
  is ever exceeded: at the limit, new videos are refused, waiting ones wait until there is room, and one that
  came out black fails and is refunded. A file that no video can be made from doesn't count, but has to be fetched
  first. So the limit for a day also ends it after half as many songs again.
- `MAX_STORED_GB` limits the room that finished videos take together, until they expire or are deleted. New ones are
  refused once it is full, or will be with those that are waiting, going by what such videos usually take. If they
  turn out larger, the last ones wait until there is room again, so at most one video goes over it. An account gets a
  tenth of it, or what `MAX_STORED_GB_PER_ACCOUNT` says, plus what it had waiting when it got there.
- `MAX_DOWNLOAD_GB_PER_DAY` limits everything that is sent in a day, the website's own files included. The videos
  of one account get at most a tenth of it, and one address a fifth, unless
  `MAX_DOWNLOAD_GB_PER_DAY_PER_ACCOUNT` and `MAX_DOWNLOAD_GB_PER_DAY_PER_NETWORK` say otherwise. The first two
  copies of a video don't count toward those two, but may take at most 40% of the total. A 15 minute video in
  4K60 can be 7 GB, so choose a total that is many times that. With files in S3, 35 is the least for two
  copies of such a video. At 0 the website and the API don't answer either. The count is not exact, so set a
  spending cap or a limit in the firewall at your provider as well. See
  [Downloads](docs/OPERATIONS.md#downloads).

It doesn't start without these limits when `PUBLIC_URL` or `HOST` lets other machines reach it, and says which ones are
missing. For a preview on a disk of 100 GB, these are numbers to start with. 0 allows nothing, and a very large number
is as good as no limit.

```sh
MAX_RENDERS_PER_DAY=50
MAX_RENDERS_PER_MONTH=500
MAX_DOWNLOAD_GB_PER_DAY=50
MAX_STORED_GB=40
```

40 GB is enough for 500 free videos a month, which are kept for 3 days, but not for as many paid ones, which are kept
for 30. It holds about 130 songs of 4 minutes in 1080p, or 44 in 4K, and is full after that. 500 of them a month take
160 GB in 1080p and 450 GB in 4K, so set `MAX_STORED_GB` and the disk to what you want to sell.

Uploads are refused when less than 5 GB of disk is free, on top of what the video that is being made can
still take. One that no video is made from is deleted after two hours, the others after three days. A video
that might not fit on the disk is refunded before it is rendered. See [Disk space](docs/OPERATIONS.md#disk-space).

### Hosting the page

`pnpm site` puts the page and the samples on AWS, see [Hosting](docs/HOSTING.md). The [runbook](docs/ops/runbook.md) has
what to do when something is wrong with it.

### Operating it

The database is Postgres. By default it runs inside the service and is stored in `DATA_DIR`. Set `DATABASE_URL` to use
a server.

[docs/OPERATIONS.md](docs/OPERATIONS.md) covers the database, deploys, restarts, health checks and backups.

## Render one video without the service

Needs Docker. The first image build takes a few minutes.

```shell
pnpm install
pnpm renderer:build
pnpm render song.mp3 video.mp4 --quality 1080p --preset one.milk --preset two.milk
```

Presets are shown in the order given, 15 seconds each by default (`--preset-seconds`), starting over
if the song is longer. `pnpm presets:fetch` downloads the
[Cream of the Crop](https://github.com/projectM-visualizer/presets-cream-of-the-crop) pack, about
9,800 presets, to `data/presets/pack`. `--gpu` renders on an
NVIDIA GPU and needs the NVIDIA container toolkit.

## The website

![The website, with the code of a preset behind it](docs/website.jpg)

The letters behind the page are the equations and shaders of a preset, and the colors are the picture
that code draws. The mouse opens a hole to see the plain picture. When a video on the page plays, it
takes over, written in the code of the preset it is showing.

The rest of the page is black and white, so all color comes from the visuals.

The four loops in `public/backdrop/` are also the example at the top of the page. `pnpm backdrop <preset id> ...`
renders others into `data/backdrop`, which isn't in this repository, and the page then shows those instead. An open
page goes through twelve by itself and then repeats them, since each takes a few megabytes.

`pnpm backdrop` leaves out presets that flash over a large part of the picture. That check is rough and doesn't
prove that a loop is safe for everyone. With `--public` it replaces the four, and tests fail if one of them is in
`presets/removed.json` or flashes too much.

People without a song at hand can try one of ours, and watch what came out of it. `pnpm samples list.json`
makes those from songs and finished videos and puts them in `data/samples`, which isn't in this repository.
Each video is there in 4K, 1080p and 720p, and the browser switches between them by how fast the connection is and how
large the video is shown. Browsers that play HEVC get that, since H.264 shows blocks when a lot moves. Most browsers do that with [hls.js](https://github.com/video-dev/hls.js), which comes from
`node_modules`. Making them takes hours for a song of four minutes, or minutes with
`RENDERER_GPU=true` and an NVIDIA GPU, and about 3 GB.
When a song ends, the next one in the list plays, until the last.
Without that folder the page leaves them out. You need the rights to publish and hand out these songs: anyone
can download them, and make videos from them. The list looks like this:

```json
{
  "by": { "name": "Artist", "url": "https://example.com" },
  "samples": [
    {
      "id": "song",
      "title": "Song",
      "audio": "song.flac",
      "video": "song.mp4",
      "presetSeconds": 10,
      "presets": ["f5d2fe69f7e4"]
    }
  ]
}
```

With `<html lang="en" data-soon>` in `index.html`, the page shows the visuals and samples, says that it opens soon, and
calls no API. So it can be put online as plain files before the rest is.

The font is [Martian Mono](https://github.com/evilmartians/mono), under the SIL Open Font License.

## Benchmark

`pnpm benchmark --per-hour 0.41` renders a 4 minute song in several formats and prints what each video
costs on a machine with that hourly price. The song and presets are always the same, so machines can be
compared. Options: `--gpu`, `--cpus`, `--parallel`, `--formats 1080p60,4k30`, `--seconds`.

`pnpm costs --per-hour 0.41` does the same for the videos that people made in the last 30 days, and compares it with
what their credits bring in after the card fee. Options: `--days`, `--minutes`, `--per-gb-month`, `--fee 2.9+30`. Without a
`DATABASE_URL`, stop the service first. Credits that were given away bring in nothing, so the real income is lower. If a
video's worker died, only the last attempt counts. The time that a machine waits for work isn't in there either, which matters if
it's paid by the hour.

## Presets

A preset's id is the start of its file's SHA-256, so it stays the same when a file is renamed or the
pack is updated. Names with profanity in them are shown as "Untitled" and the start of the id, by the word
list in `src/presets/names.ts`. Two lists of id to reason keep presets out of the service:

- `presets/removed.json` is edited by hand, for authors who ask and for anything unsuitable.
- `presets/screened-out.json` is written by `pnpm presets:screen`. It renders 8 seconds of every
  preset to find the ones that crash, stay black or white, or don't move, and saves a thumbnail of
  the rest to `data/presets/thumbnails`. That takes about an hour on 24 threads and picks up where it stopped.

## Development

Needs Node 24 and pnpm (`corepack enable`).

```shell
pnpm install
pnpm check            # lint, types and unit tests; CI runs the same command
pnpm fix              # apply formatting and safe lint fixes
pnpm test:processes   # starts, stops and kills the service, no Docker needed
pnpm test:aws         # stores files and calls the worker, with something that plays AWS in Docker
pnpm test:web         # clicks through the website in Chrome (or the browser at CHROME_PATH)
pnpm test:render      # renders real videos, needs the image from pnpm renderer:build
```

Conventions for people and coding agents are in [AGENTS.md](AGENTS.md).

## License

GPL-3.0, see [LICENSE](LICENSE).
