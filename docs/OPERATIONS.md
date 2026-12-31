# Running the service

One process on one machine, with uploads, videos and presets in `DATA_DIR`. A second copy may run on the same
machine and folder for a moment, while a deploy replaces the first. More copies, or copies on different
machines, are not supported, since they need the same files.

## The database

It is Postgres. There are two ways to run it:

- **Without any settings**, it runs inside the service ([PGlite](https://pglite.dev)) and is stored in
  `DATA_DIR/database`. Only one process can use it. Another one waits up to 20 seconds for it, and then gives up.
  It survives when the process is killed. A power cut can damage it, since it doesn't wait for the disk, so
  back it up.
- **With `DATABASE_URL`**, it is a server of yours, such as `postgres://user:password@host/name?sslmode=verify-full`,
  and two copies can use it at once. The user has to be allowed to create tables. The address of an Aurora DSQL
  cluster, `postgres://admin@<cluster>.dsql.<region>.on.aws/postgres`, works without a password: it signs in with
  the AWS credentials of the machine. A token as the password works too, but only
  for tests: it runs out after 15 minutes, or a week at most, and then the service can't connect anymore.
  All queries keep to what DSQL has, but the tests in CI only run on Postgres.
  `TEST_DSQL_URL=postgres://... pnpm test:dsql` runs the ones with two copies at once on a cluster. They delete
  everything in it, so make one just for that and never use it for anything else, also not afterwards.

## Deploying, stopping and restarting

With a `DATABASE_URL`, start the new copy, wait until its `/v1/back/health` answers 200, then send the old one SIGTERM.
With the database in `DATA_DIR`, stop the old one first. The site is gone for a few seconds then. Links to files are signed, so both copies need the
same `LINK_SECRET`.

- **SIGTERM** stops the current render and puts it back in the queue, which doesn't count as an attempt.
  The site answers until that is done. Then open requests get 3 seconds, so a long upload or download is cut
  off. It all takes at most 15 seconds, and usually one. Give it 20 before killing it.
- **If the process is killed**, its render is started over by whichever copy runs next. Each running render
  belongs to one process, which renews a lease on it. A minute after the last renewal it is up for grabs. After
  the second time, the render fails and the credits go back.
- **Containers** of a killed process are removed when its render is taken over. They also have a time limit of
  their own.

A render always starts from the beginning. What was done before a restart is lost, but it isn't charged
twice. During a deploy two videos can be rendering at once, one per copy.

## Health

`GET /v1/back/health` answers 200 or 503, and says which commit is running:

```json
{
  "ok": true,
  "commit": "4f6a7e5…",
  "checks": { "worker": true, "database": true },
  "waitingSeconds": 0
}
```

- `worker` turns false when nothing has worked for two minutes: the worker is stuck, Docker or the
  renderer image is missing, the disk has less than 1 GB free, or the database can't be written to. Each step of a render is
  allowed its own time limit on top, so a long video is not a failure. The log has the reason.
- `waitingSeconds` is how long the oldest video has been in the queue. It never makes the check fail, since a
  restart doesn't help. Set an alert on it. It also grows when `MAX_RENDERS_PER_DAY` or
  `MAX_RENDERS_PER_MONTH` is reached, since videos in the queue then wait for the next day or month, and at
  `MAX_STORED_GB`, until older videos expire. That is rare, since new ones are refused before it gets there.
- `commit` comes from the `COMMIT` setting, or from git when running from a checkout.

Restart the service when `/v1/back/health` fails or doesn't answer for a few minutes. The process also exits if it can't
start, so something has to start it again.

It answers up to 120 times a minute for each address, also at the limits on downloads.

Not covered: `/v1/back/health` says nothing about payments, or about the disk before it is full. A render that hangs is
only noticed at
its time limit, which is hours for long 4K videos.

## Logs

The service and the worker write one line of JSON for each thing that happens, to standard output. Each has `time`, `level`
(`info` or `error`) and `message`. What is about a video has its `id`, so searching for that shows all that happened to it:

| Message           | What else it says                                                                       |
| ----------------- | --------------------------------------------------------------------------------------- |
| `render queued`   | `accountId`, `uploadId`, `credits`, the quality and frame rate, how presets were chosen |
| `render started`  | `attempts`, `secondsSinceQueued`                                                        |
| `render done`     | From the worker: seconds for getting the song, the work with all tries, and storing     |
| `render finished` | `credits`, `quality`, `durationSeconds`, `bytes`, `attempts`, `secondsSinceQueued`      |
| `render failed`   | From the worker: `code`, and the `error` with what the tool said                        |
| `render gave up`  | `code`, and the `credits` that went back                                                |
| `payment`         | The event, and whether it was `applied`. It wasn't if it came before                    |
| `requests`        | Once a minute, how many there were by route, status and reason for refusing them        |
| `slow request`    | One that took over 3 seconds until its answer began: `route`, `status`, `ms`            |
| `request failed`  | A mistake of ours: `route`, and the `error` with where it happened                      |

Accounts, uploads, sign-ins and keys have lines when they are made or deleted, too. What happens during a request has its
`requestId`, and the `accountId` if there is one. The answer has the same id as `x-request-id`.

A worker on another machine also sends its lines to the service, which writes them to its own log with `from: "worker"`
and the time over there as `loggedAt`. If the service can't be reached, up to 2,000 lines wait for it. When an answer gets
lost, some lines come twice. Only asking for work and rendering count as a sign of life, not these lines.

Keys, cookies, signed links, addresses, and the names of files and songs are never logged, and a test looks for them. What
a media tool says about a broken file can still quote a little of it.

## Calls from a schedule

With an `OPERATOR_TOKEN` of 32 characters or more, a schedule outside can call the first two of these with it as the bearer token. The third is for you:

- `POST /v1/back/clean-up` does what the service does by itself every ten minutes. It answers 200, or 500 if something is left, and
  does no harm twice.
- `POST /v1/back/pause` with `{"until": "2027-01-01T00:00:00Z"}` takes no new accounts and free videos until then, for two
  days at most. Without credits for sale, that is all videos and uploads. With a sale, credits still buy videos, also ones
  that were a gift. What waits or is being made goes on. A time in the past ends it.
- `POST /v1/back/take-down` with `{"video": "..."}` is for complaints. It takes the id of a video or a link to it, also one that
  has ended, and deletes the song and every video made from it. `"closeAccount": true` closes the account too, with all
  its files. It answers with the id of the account, so that you can note who it was: the terms promise to close
  accounts that do it repeatedly. While one of the videos is being rendered, it answers 409, and has to be sent again.
  Someone who complains mostly has a link to YouTube. The description that we suggest there has the id, as `ren_...`. Without it,
  ask for the date, the length and the visuals, and look for those in the log. It can't always be found. The same song
  uploaded twice counts as two, and only closing the account gets both.

None counts toward the limits on requests and downloads, so they still work on a day when those are used up. One
failed clean-up is no reason for an alarm, since the next one does the rest. Several in a row are.

## As two halves

`ROLE` splits the service for a place like Lambda, where nothing runs between requests. Both halves run `node src/main.ts`
with the same settings, except for the tokens:

- `ROLE=public` answers visitors: `/v1/` and `/mcp`. The page, the pictures of presets, `/llms.txt` and `/openapi.json` have to
  come from somewhere else.
- `ROLE=back` answers `/v1/back/`: Stripe, the worker, the health check and [the schedule](#calls-from-a-schedule).

Everything else is a 404, whatever is in front of them. Both need `DATABASE_URL`, `LINK_SECRET` and `S3_BUCKET`. Only the
back gets `WORKER_TOKEN` and `OPERATOR_TOKEN`. They only read `DATA_DIR`, for the list of presets. Neither has a timer, so
without the schedule nothing is ever deleted.

Neither half may change tables, and each has a login of its own to the database. Before a new version starts, update the
tables and give both logins their rights:

```shell
DATABASE_URL=... pnpm tables <login of the public half> <login of the back>
```

Here, `DATABASE_URL` has a login that may change tables. The other two have to exist. It can be run again at any time, also
if it stopped halfway. A half doesn't start before the tables are new enough and it can read all of them. Newer tables
than it knows are fine, so going back to the version before works too. `pnpm tables` of that version then only gives
rights, and changes nothing else.

On Lambda, the service listens where `AWS_LAMBDA_HTTP_ENDPOINT` says. With `SECRETS_PATH=/some/path`, it reads its secrets from
the Parameter Store, as `/some/path/LINK_SECRET` and so on, and they must not be in its settings as well. The public half
reads `LINK_SECRET` and `DOWNLOADS_PRIVATE_KEY`, and the back also `WORKER_TOKEN` and `OPERATOR_TOKEN`.

There can be several copies of each, and this is what they share:

| Limit                                                        | Counted                                                   |
| ------------------------------------------------------------ | --------------------------------------------------------- |
| New accounts, uploads, renders, credits, sign-ins, the pause | In the database, for all copies                           |
| Downloads of videos: in total, by account, address and video | In the database, with each link to a video                |
| Requests of an address                                       | In each copy, so something in front has to limit them too |

## Rendering on another machine

The website needs very little of a machine, and rendering a lot. With `WORKER_TOKEN` set, the service doesn't
render. One worker on another machine does.

The worker opens files from strangers, and a container is not a perfect wall. **On a personal computer, run it in a
virtual machine.** On Ubuntu 24.04 with systemd:

```shell
(umask 077; openssl rand -hex 32 > ~/worker-token)  # the token, the same as WORKER_TOKEN of the service
sudo env SERVICE_URL=https://... FILES_URL=https://... WORKER_TOKEN_FILE=~/worker-token \
  COMMIT=$(git rev-parse HEAD) worker-vm/install.sh
journalctl --namespace=trackmelt-worker -f          # its console
```

- It downloads an Ubuntu image and QEMU. The machine then sets itself up, with Docker, Node, the presets and the
  renderer from that commit, which has to be on GitHub.
- The machine sees none of this computer's files. It runs as a user of its own, `trackmelt-worker`, that the firewall
  only lets reach the internet and this computer's DNS: not this computer, the home network or a VPN.
- Nothing can connect to it, and there is no login. To change or update anything, run `install.sh` again with another
  commit. It replaces the whole machine. A video in progress goes back to the queue.
- It renders on the CPU, with `VM_CPUS` threads (12), up to 12 GB of memory and `DISK_GB` of disk (60).
- Its log is kept for up to 30 days.
- `sudo worker-vm/install.sh remove` takes everything away again, except for the packages.

A Docker directly on the machine needs all of this first, before a public website is connected to it:

- A user of its own for the worker, that isn't in the groups `docker`, `sudo`, `lxd`, `video` or `render`.
- Rootless Docker for that user. `pnpm worker` refuses to work without it, also for a service on localhost,
  which may be a tunnel. So does `pnpm start` when it renders and `PUBLIC_URL` or `HOST` lets other machines
  in. `ALLOW_ROOT_DOCKER=true` turns that off, for trying things out with your own songs and never for those
  of strangers, unless the whole machine is there for nothing else, like the virtual one above.
- Limits that work: rootless Docker ignores the ones on CPU, memory and processes unless systemd passes them on.
  `docker info` warns about it, and `docker run --rm --memory=64m projectm-renderer cat
  /sys/fs/cgroup/memory.max` has to print 67108864.
- Home folders, backups and other disks hidden from both the worker and its Docker.
- `DATA_DIR` on a file system of its own with a fixed size, mounted with `nosuid,nodev,noexec`.
- Rendering on the CPU at first. The GPU's driver is a large piece of code that containers talk to directly.

```shell
umask 077; openssl rand -hex 32 > worker-token      # the token, the same on both sides
pnpm renderer:build                                 # in the Docker that will be used, after each update

WORKER_TOKEN="$(cat worker-token)" pnpm start       # the website
SERVICE_URL=https://... WORKER_TOKEN_FILE=worker-token pnpm worker      # the other machine
```

- The worker only makes calls to the service, so its machine needs no open port. While it is off, videos wait.
- Its token is good for taking the next video, one at a time, and for the song and result of that one. It
  doesn't give access to accounts, credits or other files. Whoever has it could still go through the queue
  and get every song in it, so change it on the service if it gets out, and
  restart both sides.
- Both sides need the same presets, and should run the same version. If they don't fit together, the worker
  gets no work and says why in its log.
- Songs and videos go over links that the service hands out for them. They lead to `PUBLIC_URL`, or
  to the bucket with files in S3. If that isn't the same host as `SERVICE_URL`, set `FILES_URL` of the worker to it,
  such as `https://<bucket>.s3.<region>.amazonaws.com`. It has to start with `https://`. The worker follows links to no
  other host, and gets no work if they would lead to one.
- A link works for six hours, also after the token was changed. A new `LINK_SECRET` ends all links at once, also those
  that visitors have.
- When the connection breaks, the worker tries again for ten minutes. If it can't be reached for a minute, the
  video goes to the next worker that asks for work, and is started over. SIGTERM puts it back at once.
- It uses 4 CPU threads unless `RENDERER_CPUS` says otherwise. `RENDERER_GPU=true` uses the GPU.
- `/v1/back/health` of the service has `workerSilentSeconds`, the time since a worker last called. A worker that is off
  isn't a failure of the website, so set an alert on it, or on `waitingSeconds`. With `QUEUE_URL`, an idle worker only
  calls about once an hour.

## Files in S3

By default, songs and videos are in `DATA_DIR`. With a worker on another machine, they can be in a bucket, and the
service never sees them. Downloads go through CloudFront. This has only run against an emulator so far, see
[PLAN.md](PLAN.md).

| Setting                 | What                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------- |
| `S3_BUCKET`             | Name of the bucket. The region and the login come from the usual settings of AWS      |
| `DOWNLOADS_URL`         | Where CloudFront has the bucket. Videos are at `/videos/`, and songs are sent there   |
| `DOWNLOADS_KEY_ID`      | Id of the public key in the key group of that rule                                    |
| `DOWNLOADS_PRIVATE_KEY` | The private one in PEM                                                                |
| `QUEUE_URL`             | An SQS queue, so that the worker is told about new videos. It otherwise asks for them |
| `QUEUE_LISTENER_ROLE`   | The role that the worker gets for an hour at a time. It may only receive and delete   |

CloudFront sends the videos, so the service can't count the bytes. Links to a video lead to the service, which counts the
whole video and then sends the visitor on to a link that works for 15 minutes. All requests of one address for a
video in that time are one download, also if only a part of it is played. Someone could use the second link more often
in those 15 minutes, and that isn't counted.

Songs go through CloudFront too, with a signed link to `/videos/upload/<id>?bytes=<size>` that works for 15 minutes.
`infra/edge/customer.js` has to run there before each request. It only takes a `PUT` of exactly that size, and puts the
file at `uploads/<id>` in the bucket. Without it, a link to a video could be used to replace it. So the bucket has to let
CloudFront write there. If `DOWNLOADS_URL` isn't the address of the page, it also has to answer what browsers ask before
they send a file somewhere else (CORS). S3 charges for each request, also for a file that it refuses, so an account gets
three links in 15 minutes, and everybody together half as many again as `MAX_RENDERS_PER_DAY`.

**A public service with a bucket needs its CloudFront distribution on the flat-rate plan.** There, more traffic costs
nothing extra. Without the plan, it is charged by the GB with no upper limit, see [Hosting](HOSTING.md). The service
can't tell which one it is. The `dev` stage never has the plan, so don't open the service to the public there.

Start with a new database. The service doesn't move files, so songs and videos from before would be missing.

**Each service needs a bucket of its own.** Cleaning up deletes the files that the database doesn't know, and to another
database those are all of them. So the first clean-up leaves the name of its database in the bucket, as `database-name`. The
service has to be able to read and write that file, and no rule of the bucket may delete it. With any other database, none
of these files are deleted, `clean up failed` is logged at the step `leftovers`, and `/v1/back/clean-up` answers 500. If the
files do belong to the new database, delete `database-name`, and the next clean-up puts the new name there.

## Signing in with Google

Passkeys work without any setup. For "Continue with Google" as well:

1. In the [Google Cloud console](https://console.cloud.google.com/auth/overview), make a project and fill in the
   branding: name, home page and a contact address. The audience is "External", and it has to be published, or
   only test users can sign in.
2. Add the scope `openid`. The service asks for nothing else, so it never sees a name or an email address.
3. Create a client of the type "Web application". Its authorized redirect URI is `PUBLIC_URL` followed by
   `/v1/session/google/callback`, letter by letter, such as
   `https://videos.example/v1/session/google/callback`.
4. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and restart. With only one of them, the service doesn't
   start.

If it fails, the log has `sign-in failed` with the reason. Without the two settings the button is gone, and people
who only connected Google can't get in from a new browser.

## Sessions and passkeys

- A session lasts 180 days after the last visit. Only a hash of it is stored. Signing in, or adding a way to
  sign in, replaces it with a new one.
- "Sign out everywhere" ends all sessions of the account, and removing a passkey or Google ends all others. The
  API key keeps working until it is revoked.
- Someone who loses every passkey and has not connected Google can't get back in. We don't know whose account it
  is, so don't move one because somebody asks.
- In a saved account, adding or removing a sign-in, creating a key and deleting the account need a sign-in from
  the last ten minutes. The page asks for it. A key alone can't delete such an account.
- An account without a sign-in belongs to whoever has its cookie, or a key from `POST /v1/accounts`. The first
  one to save it with a passkey or Google keeps it, and that ends all other sessions. Revoking the key of an
  account without a sign-in ends them too. So someone else who has that key can shut the owner out, by saving
  the account first, or by opening a session and revoking the key.
- Keys that people create on the page start with `pms_` and only work for the API. Where nobody can save an
  account, on plain http without Google, they are the only way back into one and start with `pm_`. After
  a move to https, those still open accounts that aren't saved.
- An address can make 30 requests a minute to sign in, which is about 15 tries. The rest get a 429. Copies of the
  service count these together.
- Changing the host name in `PUBLIC_URL` ends all sessions and makes every passkey useless.
- When someone signs in from a browser that had an account of its own, that one is closed and `accounts.moved_to`
  says where everything went. Payments that still arrive for it go there too. Its API key stops working, and
  free credits are not moved.
- Browsers from before there were sessions still have API keys. The first one opens its account. Any others stay
  as they are until the person clicks "Move it here".
- `POST /v1/checkout` also sells to accounts without a sign-in, since scripts have none. Only the page asks
  people to save theirs first.

## Limits per address

New accounts, their free credits, uploads, free videos, failed videos, downloads and requests a minute are limited per
address. For that, an address is what one home or office gets from its provider: a single one with IPv4, and a /56 with
IPv6.

Some get a /48 instead, which is 256 times as large. Others share one with their provider's other customers, such as
people on their phones. So a whole /48 may do three times what a single home may. `networksOf` and `limitsFor` in
`src/service/network.ts` decide this for all limits. Only scrambled forms of these networks are stored, for a day.
Versions before this one counted IPv6 by /64. So on the day of the update, homes on IPv6 can get that day's limits
and free credits once more.

An address can make 6000 requests a minute, whatever they are for. Opening the page takes about 20, and someone who
looks through presets or moves around in a video may need a thousand. After that, connections are closed without an
answer until the next minute, which a proxy in front may show as a 502. Up to 600 of them can be calls to the API, not
counting pictures. More calls get a 429 with `Retry-After`, which the limits for a day leave out.

- `/v1/back/health` has a limit of its own instead, 120 a minute for each address. That is ten monitors that ask every five
  seconds.
- Requests with the token of the worker have no limit.

## Limits on media tools

Everything that touches an upload runs in a container without network, capabilities or a writable root. It
also has a limit on time, memory, processes, messages, and the number and size of its files. A running
service or worker removes containers that are past their time every ten minutes, also those of others.

Uploads are only ever opened by `ffmpeg-audio`, a build of ffmpeg that knows common audio formats and
nothing else. **Rebuild the image when ffmpeg has a new release** (`FFMPEG_VERSION` in `renderer/Dockerfile`).
Dependabot opens a pull request when the Ubuntu image changes, which also brings in Ubuntu's fixes.

Files the service writes can only be read by the user it runs as.

## Disk space

A 20 minute video in 4K60 can take 9 GB, and twice that in `DATA_DIR/work` while it is being made. The renderer
is stopped when a file gets over 12 GB, or all its files together over 24 GB. That is checked once a second and doesn't see
deleted files that are still open, so only a disk of a fixed size is a real limit. Use a disk of its own for
`DATA_DIR`, so that a full one doesn't stop the machine, and set an alert on the free space.

`MAX_STORED_GB` keeps finished videos from filling the disk. Leave 30 GB of it for making the longest video, uploads
and the database.

Once the length of a song is known, and before anything is rendered, the most that its video can take has to be
free: twice where it is made, once in `DATA_DIR/files`, and 1 GB to spare on both. What uploads on their way may still
take isn't free. If there is too little, the video fails with `no_room` and is refunded, so a disk that can't take the
longest videos still makes the others. The longest one needs 20 GB. The same happens to a video if the disk fills up
while it is made, and it isn't rendered again. An account can have 10 of these a day.

Uploads are refused below 5 GB, plus what the video that is being made can still take. That shrinks as it is written,
and ends a minute after its worker was last heard of. Below 1 GB nothing is rendered: videos stay in the queue without
losing an attempt, and go on by themselves once there is room. After two minutes of that `/v1/back/health` fails, unless it is
the service's disk and the worker is on another machine. `waitingSeconds` grows in both cases. A worker elsewhere waits
about ten minutes with a finished video for room at the service.

## Downloads

`MAX_DOWNLOAD_GB_PER_DAY` counts whatever leaves the service: videos, samples, the website, and what the API
answers, also when that is an error. Days are in UTC.

- Videos and samples stop at 90% of the total and of the share of an address. The rest is for the page and the
  API, so people can still see their videos and what is going on. At 100%, those stop too. With a limit of 0,
  that is right away.
- A single video can be sent 10 times a day, and the samples get at most a fifth of the total.
- The first two copies of a video don't count toward the shares of its account and of an address. They have a limit of
  their own: 40% of the total for all new videos of one account, and as much for one address.
- With files in S3, a video can't be cut off later. So it has to fit into what is left of the 90%, and a new one into
  what is left of the 40%, unless it is the first of the day.
- At the limit for everyone the answer is a 503, and at the one for an account, an address or a video it is a 429.
  A download that is under way then is cut off. After 1000 of these answers to one address, its connections are
  closed without one for the rest of the day.
- `/v1/back/health`, a worker with the right token and payments with a valid signature count toward the total, but are never
  refused. Anything else under `/v1/back/worker/` and `/v1/back/webhooks/` is a request like any other.
- An address is what `PROXIES` makes of it, so set that right, or everyone shares one.
- The total is saved every minute and when the service stops. It goes on from there after a restart, and two copies
  during a deploy hear of each other's part that way. The counts for accounts, addresses and videos are only in
  memory, so each copy has its own, and they start again with it.
- With the default shares, five busy addresses can use up the day between them. Then the site answers with a 503 until
  midnight UTC. Before a day with many visitors, raise the total, or add a limit for each address at your provider.

This is a brake and not a guarantee. Headers are estimated, what is under way may send a little more, and what
the network adds isn't counted. So set a spending cap or a limit in the firewall at your provider as well.

What a CDN answers from its own cache doesn't reach the service and isn't counted.

## Payments that need a refund

Deleting an account closes its open Stripe Checkout pages. Someone can still pay in the same moment, a slow
payment method can take days, and Stripe may not have been reachable to close the page. No credits are
added then, and the log has this line, once for each payment:

```json
{
  "message": "paid after deleting the account, refund this",
  "level": "error",
  "accountId": "acc_…",
  "payment": "pi_…",
  "amount": 500
}
```

Set an alert on `"level":"error"`, and refund the payment in Stripe's dashboard. Nothing does that by itself. Other errors
set it off too. Those with `"from":"worker"` are about rendering and never about a payment, and after an outage
several can come at once.

## Database updates

The tables are updated when the service starts, also if two copies start together.

The service refuses to start on a database from newer code. So after an update that changed the
database, going back to the old code means restoring a backup from before it. Fixing the problem in a new
version is usually better.

A copy that is still running keeps working while a newer one updates the database, as long as
migrations only add things. `src/service/migrations.ts` has the rules.

Versions before Postgres kept everything in `service.sqlite`. Nothing reads that anymore, so accounts start anew.

## Backup and restore

```shell
pnpm backup /backups/$(date +%F)                    # the database and DATA_DIR, except work in progress
pnpm backup /backups/db-$(date +%FT%H%M) --database-only
```

It needs `DATA_DIR`, `DATABASE_URL` if there is one, and none of the other settings. So does `pnpm restore`.

With a `DATABASE_URL`, the service can keep running. Otherwise stop it first, or the backup is refused. The folder
only gets its final name once the backup is complete. The database is a text file in there, `database.jsonl`, that
can be restored to either kind.

Nothing runs these on its own. Schedule them, copy the result to another machine, and delete old ones. Accounts,
keys, passkeys and credits are all in the database, and it is small, so back that up often. What was written after the last
backup is lost.

To restore, stop the service, move the old `DATA_DIR` away, create an empty database if you use a server, and run:

```shell
DATA_DIR=/new/data pnpm restore /backups/2027-01-31
DATA_DIR=/new/data pnpm start
```

After that:

- If the backup has only the database, run `pnpm presets:fetch` as well (it writes to `data/presets`). Videos
  and uploads that aren't there can't be downloaded or used again.
- Videos that were waiting or rendering at the time of the backup are made again.
- Purchases, refunds and disputes since the backup are missing. Resend their webhook events from Stripe's
  dashboard, in any order. That works for 15 days, and for 30 with `stripe events resend`. An event that was already counted does nothing. An account made after the backup is
  gone, so refund what it bought.
- Passkeys, Google accounts and API keys that people removed since the backup work again, and the ones they
  added are gone. Someone who saved their account since then can't get into it anymore, and neither to its
  credits. Nobody else can tell whose it is, so back up the database at least every hour once people buy.
- With files in S3, a restored database counts as another one, since it doesn't know the latest files. So they stay in
  the bucket until you [say that they can go](#files-in-s3).
- That doesn't hold for a restore by Aurora DSQL itself, to an earlier moment or from AWS Backup, since it brings back
  everything. The clean-up would then delete all songs and videos made since that moment. So run `DELETE FROM origins` on
  the restored database before the back half starts.
- Accounts, uploads and videos that people deleted since the backup are back, and nothing deletes them
  again. If the old database can still be read, back it up too, and this lists the accounts:
  `grep '"closed:' database.jsonl | grep '"moved_to":null'`. Don't keep backups for
  longer than you need them, since deleted files stay in there too.

`pnpm test:processes` backs up a running service, restores it to an empty folder and starts it there. Still, try
it with your own data once.
