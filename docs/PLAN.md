# Plan

A web service that turns an audio file into a projectM video. 720p is free, higher quality costs
money. People can choose, filter and retry presets, and everything the website does is also an API
that agents can use.

What exists so far is marked under [Phases](#phases).

## Architecture

```
browser / agent ──► API and website ──► job queue (Postgres) ──► worker ──► renderer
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

## Hosting

No server. Everything but the rendering runs in AWS in us-west-2, set up with [Alchemy](https://alchemy.run), and costs
next to nothing while nobody is there. Videos are made at home on a desktop, on its CPU at first and later on its GPU.
The worker there only makes calls to the website, so no port is open at home. While that machine is off, videos wait.
What has to be in place on it first is in [Operations](OPERATIONS.md#rendering-on-another-machine).

```
browser / agent ──► CloudFront ──┬──► S3: the page, presets, samples, finished videos
        │                        ├──► public function: the API ────────► Aurora DSQL
        │              Stripe ──►└──► back function: webhooks, worker ──►     ▲
        │                                    │                                │
        │                         "new work" ▼          takes it, says how far it is
        │                                   SQS ──► worker on the desktop ────┘
        └── uploads, through CloudFront to S3 ◄─────┘ the worker goes to S3, with signed URLs
```

- **What counts is in the database**: credits, the queue, and who works on what. A message, an environment of a function or
  a worker can be lost at any time, and nothing is lost with it but time.
- **Two functions with the same code**: the public one for people and agents, and a back one for Stripe's webhooks, the worker
  and what runs on a schedule. Each has its own limits, so a rush on the public one doesn't touch videos and purchases.
- **CloudFront** on the free flat-rate plan: 100 GB and a million requests a month. There are no overage charges. Someone who
  goes far over it may get slower delivery, sometimes after a single month. 100 GB is about 80 views of a four-minute
  sample in 4K. It includes the DNS zone, a firewall and the certificate, and leaves out access logs and response headers
  of our own, so a CloudFront Function adds the content security policy. AWS accounts on the Free Tier can't have this
  plan.
- **Paths**: the plan allows five rules for paths, and five for the firewall. S3 is the default, and the function at CloudFront
  answers 404 to what it doesn't know, so scans for other people's software don't wake anything, and the page doesn't need the
  API to show up. `/openapi.json` and `/llms.txt` are files of the release. The default is one of the five, so these four
  are all there can be:

  | Path               | Goes to             | What                                                |
  | ------------------ | ------------------- | --------------------------------------------------- |
  | `/videos/*`        | S3                  | Finished videos. Only this rule checks signed links |
  | `/v1/back/*`       | the back function   | Stripe's webhooks, the worker and the health check  |
  | `/v1/*` and `/mcp` | the public function | Everything else. These are two rules                |

  Once `/v1/*` goes to the function, don't roll the page back to a release that asks for the code of presets under
  `/v1/presets/`. It wouldn't get it anymore. A stage with an API has the pictures and code of all presets in the bucket,
  not only the code of those in the samples. The function at CloudFront is too small to list them all, so S3 answers for those that
  don't exist, and a removed preset has to go from the bucket too.
- **Lambda Web Function**: runs our Node server as it is, with many requests in one environment. CloudFront signs its
  requests to it (`IamAuth`), so nobody gets around the firewall. The
  signature has a header of its own and leaves our `Authorization` alone, and requests with a body need no hash. The free
  plan has no policy of ours for which headers are passed on, so it has to be tried whether one of AWS's own takes
  `Authorization` along. If not, a CloudFront Function copies it to another name.
- **Aurora DSQL**: Postgres that costs nothing while idle, with 100,000 units of work and 1 GB free each month. The credits
  and the queue need transactions, and what we have is SQL already, so it fits better than DynamoDB. It has no locks:
  when two transactions change the same row, the second one fails at the end and has to run again. So whatever
  counts something and then adds to it has to change a row that both have in common, or lock what it read with
  `SELECT ... FOR UPDATE`. A transaction may run more than once, so nothing in it reaches outside the database. It can
  change 3,000 rows at most, so cleaning up goes in batches.
- **S3**: a signed URL is only good for one key and one size. The hourly clean-up deletes files whose time is up. A lifecycle rule is
  only the safety net, and set longer than any video is kept. One request can
  send 5 GB, and the longest video in 4K may have 9 GB, so videos go up in parts, and parts of an upload that never finished are
  deleted by a rule as well.
  The service uses it if `S3_BUCKET` is set, which has only run against a stand-in.
- **Locally** and in tests, [PGlite](https://pglite.dev) stands in for DSQL and a folder for S3, so it still runs without an account.
  PGlite has one connection and never shows a conflict, so the tests of races have also run on a real DSQL cluster.
  All 24 passed, twice, on 2026-12-25. About 15% of the transactions were refused and ran again, and the worst case took
  11 tries out of the 20 that it gets. One run takes two minutes and about 430 of the free units.
- **What the server keeps in memory** today is lost when an environment stops, and each one has its own. Sign-in tries and the
  last sign of life from the worker move to the database. The firewall limits requests per address. The limit per account in
  memory stays as a rough one, at most twice as high with two environments.
- **Timers** don't run when no environment does. Cleaning up becomes a scheduled call every hour that does no harm when two run at once.
  An environment gets about a second to stop, so nothing may depend on finishing then.

| A month                                                        | About              |
| -------------------------------------------------------------- | ------------------ |
| CloudFront, DNS zone, firewall                                 | $0.00              |
| DSQL, within the free part                                     | $0.00              |
| Two Web Functions: $2.90 for each that never sleeps, see below | up to $5.80        |
| S3: 50 GB of samples and videos                                | $1.15              |
| Key for what Alchemy knows about the real one                  | $1.00              |
| Domain, $16 a year                                             | $1.33              |
| **Total**, without tax and the desktop's electricity           | **$3.50 to $9.30** |

Prices are from AWS on 2026-12-25, for us-west-2. Nothing of this has run yet. What is set up so far is in
[Hosting](HOSTING.md#the-api).

- **What it can cost at worst.** The function is the only part that grows with traffic and has no ceiling of its own. An
  environment that is busy all day costs $5.42 a day. `maxEnvironments` can't be less than 2, and two of them come to
  $10.84 **a day**, or about $325 a month. The lowest `rateLimit` is 100 requests a second, which is no limit on the cost:
  that many all day are another $2.60. So before the API goes online there has to be an alarm, tried once for real. It goes
  by the function's own use, since the bill lags behind.
- **Limits, in this order.** The firewall limits requests per address on `/v1/*`. At half of the daily limit, new accounts
  and free videos stop. At the limit, about $1 at first, the `rateLimit` of the public function goes to 0, and it answers 503.
  It comes back by itself the next day, with the same limit. The page, the samples, webhooks and videos in the making go on
  in the meantime. New links to finished videos have to wait. Both limits go up as sales come in, not before. A deploy
  leaves a function off that was turned off. The firewall's rule leaves out `/v1/back/*`. What it
  blocks gets a plain 403, which the page has to understand. The back
  function only answers to the worker's token and Stripe's signature, but others can still wake it. It has a higher limit of its
  own, $3 a day at first, with an email at half of it. At the limit it goes to 0 too, and finished videos and
  webhooks wait as in the table below.
- **A small function looks at the use every five minutes** and does this. It runs on a schedule and needs neither of the other two.
  An alarm goes off when it fails or doesn't run, since without it there is no limit.
  The numbers are a few minutes old by then, so $1 is where it starts to act and not the most a day can cost.
- **The worker is told, and doesn't ask.** Today it asks the website for work every 5 seconds. Then the function never
  sleeps, and that would be half of the million requests. Instead, the API puts a message into an SQS queue after a video
  was ordered. The worker keeps a request to SQS open, which answers as soon as there is a message, or after 20 seconds
  without one. That is about 130,000 requests a month, of a million that are free. The message only says "look now". The
  worker then takes work from the database as before, so messages that come twice, late or never do no harm. In case one is
  lost, it also looks by itself about once an hour. It gets a login from the back function that lasts an hour and is good for this
  one queue. The code for both ends is there. Without a queue, the worker asks every five seconds as before. The page
  says that we take a break when a video has waited for two minutes and the worker hasn't called.
- **Its sign of life** is that open request, also while it renders. It doesn't listen while it can't render, such as when
  Docker has stopped or the disk is full. An idle worker checks that every few minutes. SQS counts the requests,
  and an alarm goes off when there are none for 15 minutes. If Docker stops while there is nothing to do, that takes about
  25 minutes. It works without the functions, for as long as its login lasts. No data counts as bad, and the
  all-clear can come 15 minutes late. If Docker answers but every render breaks, the worker still listens for moments, so
  several broken renders in a row need an alarm of their own, from the log. Each worker has a sign of life of its own.
- **Each wake-up costs about $0.0009**, measured on the first stage: AWS starts two copies of a function, and they are gone
  five to six minutes after the last request. The first request after that waits about two seconds. Looking every ten
  minutes would cost about $3.90 a month, close to never sleeping, so an idle worker only does it with each new login.
- **Two functions stay two.** With two copies of each that never sleep, they would cost $11.60 a month. They do go away, so
  there is no need for one function for both.
- **Encoding on the GPU** before customers' videos use it: NVIDIA's library crashed in 26 of 40 runs of ffmpeg that made a
  sample's three sizes at once with HEVC. With H.264 it was 0 of 40, but that has crashed in the tests. One size at a time, or
  without looking ahead, it was 0 of 40 with both, so samples are now made one by one. Videos are made by GStreamer, one size
  at a time, with the same library: 0 of 120 short ones crashed, and 0 of 10 whole songs at 4K60. That doesn't rule out a rare
  crash. Trying again hides it, so its log line needs an alarm.
- **On a real cluster** before anyone uses it: backing up and restoring. The tests of races have run there, see above. What it costs to
  save a picture of each video every five seconds also gets measured. If it's too much, the pictures go to S3.
- **What the stand-in for S3 can't show**: that a file of another size is refused, that a page may send one from the browser,
  what a link answers once its login has ended, for a song and for a part of a video, and that CloudFront takes our links
  and passes the name of the file on. A missing file has to be a 404, which takes the right to list the bucket. Without
  it, S3 says 403.
- **Uploads** cost nothing to receive. How many are kept is limited per account and address, and for everyone.
- **Limits on downloads**: a link to a video leads to the service, which counts all of it and sends the visitor on to
  CloudFront for 15 minutes. All copies of the service count these together.
  Before launch: Chrome keeps to the second link for all parts of a video, so one of more than 15 minutes needs a new one
  on the way. Try that, also in Safari and Firefox.
  Also an alert when the day's total gets close. And before 4K is for sale, compare how much one customer can order in a
  day with what they can download before it is deleted.
- **No caching for `/videos/*`**: use AWS's `CachingDisabled`. The name of the file is in the link, and CloudFront keeps
  `response-content-disposition` from S3, so a small function puts it into the answer. The
  policy for the page ignores the query, so someone who wants to save a video could get the cached answer for playing
  it. Few people watch the same video, S3 to CloudFront costs nothing, and a deleted video is gone at once.
- **Downloads** go through CloudFront, never straight from S3, where a GB costs $0.09 after the first 100 GB a
  month. Only the worker reads songs there directly, a few MB each.
- **To try early** on the test stage: a request with a key, one with a body, a webhook from Stripe, an MCP call, and one
  straight to the function, which has to fail.

### When something breaks

What has to happen by the time credits are for sale. Retries, credits back for a video that failed, and restoring from a
copy are there already. The rest is to be built.

| What fails                         | What people notice                              | What happens                                                                                                                                                                                                                 |
| ---------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The desktop, its power or its line | Videos wait. The page says so after two minutes | An email after 15 minutes. After a day without a video, credits come back by themselves                                                                                                                                      |
| The graphics card or its driver    | Videos take longer                              | The worker makes a short test video when it starts and each day, and goes on with the CPU                                                                                                                                    |
| A render                           | Nothing, or a short wait                        | It is tried again with other presets. After that, the credits come back                                                                                                                                                      |
| A worker, in the middle of a video | A longer wait                                   | Its claim runs out, and the video is made again. What the old one still sends has another name and is never shown                                                                                                            |
| A message from SQS                 | Up to an hour more                              | The worker looks by itself                                                                                                                                                                                                   |
| The back function                  | Videos take longer to show up                   | The worker keeps finished videos, also when it restarts, and delivers them before it takes new work. Nothing is taken from it in the first 15 minutes after a break. Stripe repeats webhooks for up to three days            |
| A bad release                      | Little                                          | A new release has to pass a test before it gets any visitors. Going back takes one command                                                                                                                                   |
| The database                       | The page works, ordering doesn't                | It is in three data centers. If it has to be restored, that makes a new one, and the functions get its address. Before the back starts on it, see [Operations](OPERATIONS.md#backup-and-restore), or it deletes newer videos |
| Stripe                             | Buying doesn't work, the rest does              | Every hour, the service goes through Stripe's own list of events of the last days, with refunds and disputes, and adds what it missed                                                                                        |
| Too much traffic                   | See above, in what order it gives way           | An email at each step                                                                                                                                                                                                        |

- **Each claim has a file of its own**, with a new name that is saved with the claim. Links go by the saved name. So a worker
  that lost the render can't replace the video of the next one, not even with a signed URL that is still good, and nothing has to be
  renamed, which S3 can't do. The hourly
  clean-up deletes what no render names, once it is older than a claim can last. A lifecycle rule can't tell the two apart.
- **What notices trouble doesn't depend on what it watches.** Credits back after a day, calling for Fargate and the limits run in the
  small scheduled function, and emails come from AWS's alarms.
- **Releases** go to the first stage, then to the real one. A migration only adds, and what is no longer used goes one release
  later, so that the release before still runs. The same goes for the worker: today it has to be the same version as
  the service and have the same presets, so each deploy would stop rendering until somebody updates the desktop. The
  service has to accept the version before as well.
- **Two things are watched from outside**: that the page answers, and that a test video gets made each day, from the
  order to the finished file.

### A second place to render

This desktop is the only one for now. While it is off, everything waits, which is fine for free videos and not for paid ones.

- **Next: Fargate**, for paid videos that have waited for half an hour, also when the desktop is busy with another one. The
  scheduled function starts a task for one render, and only that can be claimed with it. So each worker has one video at a time, where
  now there is one for all. The task gets a login for this render alone, with signed URLs for its own files, and
  the process that opens the song gets not even that. It never has the worker's token. If two tasks start for the same video,
  one of them gets nothing.
- **What Fargate can cost** has a ceiling: two tasks at a time, a number a day, a time limit for each that goes by the length of the song,
  and it stops with the monthly limit on renders. It has no GPU, so it is slower. A 4 minute song is about $0.05 in 1080p
  on 8 vCPUs and $0.21 in 4K on 16, which is a guess from the times on this desktop until one has run there. The longest videos need more than the 20 GB of
  disk that come with a task. It runs in a public subnet that lets nothing in, since a NAT gateway would cost more than all the rest.
- **ECS on this desktop** (ECS Anywhere) would start and update the worker from AWS. It needs two agents that run as root,
  and with them, whoever gets into the AWS account may also get into a computer at home. After a free start it is
  $7.48 a month, more than all the rest. systemd restarts the worker for nothing.
- **Step Functions** could decide between the two, and 4,000 steps a month are free. But who has which video, and what was paid for
  it, has to change together in the database. A second record of that could disagree with it.
- **WebSockets** would tell the worker just as fast as SQS, but hold a connection to the function, which then never sleeps.
- **[In the cloud with a GPU](#rendering-in-the-cloud)**, once there is more to do than the desktop can.

### Logs and costs

The service writes [its log](OPERATIONS.md#logs) already. Sending the worker's along, alerts and costs come next.

- **What is logged**: one JSON line for each thing that happens. Renders (queued, started, finished, failed and why, with how long
  each step took), sign-ins, credits, purchases, webhooks, deletions, the worker's comings and goings, refused requests by
  kind, and every error with a request id. Requests are counted by route and status, and only slow or failed ones get a
  line of their own, since logs cost by size.
- **What isn't**: keys, cookies, signed links, email and network addresses, names of files and songs. Accounts appear by id. A
  test compares the logs of a whole run with a list of such values.
- **Where**: CloudWatch, searchable, kept for 30 days. The worker sends its own through the website, so there is one place to look.
  Credits and purchases are also in the database, which is what counts.
- **Alerts** by email: no worker for 15 minutes, a daily test video that didn't come, renders that keep failing, errors
  above the usual, a webhook that fails, a
  budget that is half used.
- **Cost of AWS**: tags on everything, so that spending can be seen by part and by day, and a budget with alerts.
- **Cost of a video**: `pnpm costs` adds up the time on the machine and the bytes stored for each kind of video, and compares
  that with what its credits bring in after the card fee. Downloads through CloudFront's free plan cost nothing extra. Prices
  come from that.
- **Visits**: the free plan has no access logs. CloudFront's totals of requests, bytes and errors have to do at first.

There are two stages, one to try things on and the real one, and they share only the
[bucket with the page, presets, loops and samples](HOSTING.md#one-bucket-for-both). Songs and videos of customers are in a
bucket for each stage. Migrations run on the first one before
the other. What Alchemy knows about the real one is kept in AWS, encrypted. For the other it is on the computer that deploys
it. Neither has the secrets of the service, which are in AWS's Parameter Store.
The database can keep a week of its past, for cents. Alchemy can't switch that on, so the deploy
does, and `pnpm site check` looks whether it is. A copy goes to S3 every night, as a second way.
Going back also loses the purchases and credits since then, a minute's worth or up to a day's, so afterwards the
service goes through Stripe's events for that time. Restoring from both has to have worked once before credits cost money.

Steps, each of which works on its own:

1. The page, the presets and the samples on trackmelt.com, with uploads turned off.
2. The database behind an interface with async calls, in Postgres.
3. Uploads and videos in S3.
4. The API in the function, SQS, and the worker on the desktop.
5. Files named by claim, one video for each worker, and Fargate as the second place to render, before credits are for sale.

**When to pay for more.** CloudFront's next plan is $15 a month, with 50 TB instead of 100 GB, 50 GB of S3 and access logs. It
is time for it when a month gets to 80 GB, or as soon as videos sell. Going up works at once.

## Rendering in the cloud

For when the desktop isn't enough. Nothing here is needed for the preview. GPU instances also need a quota from AWS
that new accounts don't have.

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

Since then, the image has a saved list of GStreamer's plugins, so a job no longer looks at all of
them first. A 36 second song at 1080p30 went from 11.8 to 10.2 seconds on the GPU (medians of 6
runs each). On the CPU it saves about 0.3 seconds.

### Estimated cost of a 4 minute song

The clip times above, times 20, at on-demand prices in us-east-1 on 2026-12-22. These are estimates:
cloud CPUs and GPUs differ from the desktop they were measured on. The L4 in a g6 has not been
measured. Not included are Lambda's management fee, around 10%, and starting an instance, which
adds a few minutes (up to about $0.05) to the first job after a quiet period.

|         | CPU                            | GPU (g6.xlarge, $0.805/h) |
| ------- | ------------------------------ | ------------------------- |
| 720p30  | $0.027 (c7a.2xlarge, $0.411/h) | $0.028                    |
| 1080p30 | $0.050 (c7a.2xlarge)           | $0.033                    |
| 1080p60 |                                | $0.043                    |
| 4K30    | $0.19 (c7i.4xlarge, $0.714/h)  | $0.055                    |
| 4K60    |                                | $0.091                    |

**Downloads can cost more than rendering.** The 4K30 clip was 46 MB, so a song is about 900 MB. S3
charges about $0.09 per GB sent out, after the first 100 GB a month, which are free. It also can't limit
how often a link is used, so nobody can say in advance what a day of downloads costs. R2, Cloudflare's
version of S3, speaks the same API and doesn't charge for downloads, so finished videos would go there.
Uploads can stay in S3, where sending data in is free.

### Options

|                                    | GPU                          | Scales to zero      | Job limit | Verdict                              |
| ---------------------------------- | ---------------------------- | ------------------- | --------- | ------------------------------------ |
| Lambda                             | no                           | yes                 | 15 min    | Too small for 4K, dearest per render |
| Lambda MicroVMs                    | no                           | yes                 | 8 h       | Good isolation, but ARM and CPU only |
| **Lambda Managed Instances**       | yes, G-series since Nov 2026 | yes, since Nov 2026 | 90 min    | **Try first**                        |
| AWS Batch on ECS Managed Instances | yes                          | yes                 | none      | Fallback, same container image       |
| Fargate                            | no                           | yes                 | none      | Fallback for 720p                    |
| One GPU box from a cheaper host    | yes                          | no                  | none      | Cheapest if it stays busy            |

Lambda Managed Instances run a function on EC2 GPU instances in our account, for the EC2 price plus
9.75%. A queue starts the function, there is nothing to pay while idle, and the image can be the one we
have. Two things could make it cheaper than the table above: one environment can work on several
videos at once and share the GPU, and it can use a g6f, which is an instance with a fraction of an L4,
from about $0.20 an hour.

What has to be tried before relying on it:

- **OpenGL and NVENC.** AWS documents CUDA for these functions and says nothing about graphics or
  video encoding. If the driver's EGL and NVENC libraries aren't in the container, use Batch.
- **The wait after a quiet period.** AWS says several minutes, and that requests can fail when there is
  no GPU to be had. The queue has to retry.
- **Isolation.** Videos that share an environment aren't isolated from each other by AWS.

Sources: [GPU functions](https://docs.aws.amazon.com/lambda/latest/dg/lambda-managed-instances-gpu.html),
[scaling them](https://docs.aws.amazon.com/lambda/latest/dg/lambda-managed-instances-gpu-scaling.html),
[Lambda pricing](https://aws.amazon.com/lambda/pricing/),
[Batch on ECS Managed Instances](https://docs.aws.amazon.com/batch/latest/userguide/ecs-managed-instances-compute-environments.html),
[Lambda MicroVMs](https://www.theregister.com/devops/2026/06/23/aws-debuts-lambda-microvms-with-up-to-8-hours-runtime/5260035),
[S3 pricing](https://aws.amazon.com/s3/pricing/),
[R2 pricing](https://developers.cloudflare.com/r2/pricing/).

### Benchmark before pricing

`pnpm benchmark` renders the same 4 minute song with the same presets on any machine and prints the
time, the size and, given the machine's price, the cost per video. Run it on g6f.large, g6f.xlarge,
g6.xlarge and g4dn.xlarge, with `--gpu` and with `--parallel` from 1 up to where it stops paying off.
Prices get set after that.

So far there is one result, from the same desktop, on 8 CPU threads and at the price of a c7a.2xlarge:

| Format  | Time  | Speed | Size   | Cost per video |
| ------- | ----- | ----- | ------ | -------------- |
| 720p30  | 279 s | 0.86x | 159 MB | $0.0318        |
| 1080p30 | 417 s | 0.58x | 311 MB | $0.0475        |

## Tiers

|             | Free         | Paid                      |
| ----------- | ------------ | ------------------------- |
| Quality     | 720p, 30 fps | 1080p or 4K, 30 or 60 fps |
| Length      | 6 minutes    | 15 minutes                |
| Renders     | 3 a day      | by credit                 |
| Videos kept | 3 days       | 30 days                   |

**During the preview nothing is for sale.** New accounts get free credits instead, set with
`STARTING_CREDITS`, once a day per IP address. `MAX_RENDERS_PER_DAY` and `MAX_RENDERS_PER_MONTH` cap everyone
together, and count each time something is rendered, so a busy day or month can't cost more than planned.

In the code 1080p costs 1 credit and 4K costs 3, and 5 credits are $5. Those are placeholders until the
benchmark is done. Whatever the price, sell credits in packs: card fees have a fixed part of around 30
cents, which would eat a third of a $1 sale. A failed render gives the credits back. The price should
also depend on the length: 15 minutes cost almost four times as much to render as 4.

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
- If the renderer crashes on the GPU, it is tried once more with the same presets, and logged as an error each time.
- A finished video has a cover: its keyframe with the boldest shapes, since every video starts black. It is kept in the database next to how far a video is, and goes when the video goes.
- Presets that never look right are screened out ahead of time, see the README.

One limit: projectM picks colors and transition styles at random and has no seed for them. The same
sequence looks alike but not identical. Fixing that means adding a seed option to projectM, which is
worth proposing upstream before charging for "same again, better".

## API

JSON over HTTPS, described by an OpenAPI document that is generated from the validation schemas, so
the two can't drift apart.

|                               |                                                                   |
| ----------------------------- | ----------------------------------------------------------------- |
| `GET /v1/offer`               | Limits, prices and what a new account gets. No key needed         |
| `POST /v1/accounts`           | Create an account, returns an API key                             |
| `GET /v1/account`             | Credits and what is left of today's free renders                  |
| `POST /v1/uploads`            | Returns a URL to `PUT` the audio to. Needs its size               |
| `POST /v1/renders`            | Start a render. `402` says what it costs and where to pay         |
| `GET /v1/renders/{id}`        | Status, progress, the presets used, a video link when done        |
| `POST /v1/renders/{id}/retry` | New render with some presets kept or dropped                      |
| `DELETE /v1/renders/{id}`     | Delete the video now, or cancel it while it waits                 |
| `DELETE /v1/uploads/{id}`     | Delete the uploaded file now                                      |
| `DELETE /v1/account`          | Delete all files and the key. With a sign-in, only on the website |
| `GET /v1/presets`             | Search and filter                                                 |
| `POST /v1/checkout`           | Buy credits, returns a payment page                               |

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

### Accounts

Nobody signs in to make their first video. The account is made then, and a cookie remembers it. After the video
is done, the page offers to save the account with a passkey, and it asks for that before selling credits. The
API doesn't insist, since scripts and browsers without passkeys can buy too.

- **Passkeys** are the main way to sign in: nothing to remember, nothing for us to leak, and no email address.
- **Google** is optional. We ask only for an id, not for a name or an email address.
- **Apple** needs the paid Apple Developer Program, so it isn't there. The `identities` table has a provider
  for each row, so it could be added.
- Signing in takes along what the browser had before, except for free credits, or making accounts would be a way
  to collect them. Two accounts that can both be signed in to are never joined.
- The last way to sign in can't be removed. There is no recovery for someone who loses all of them, and the page
  says so while there is only one.

## Abuse and safety

- **Uploads are hostile.** They are only opened in a container without network, credentials or
  capabilities, with memory, process and time limits. Size is checked while uploading, length after
  decoding. The service never fetches URLs that users give it.
- **In the cloud**, a job can't start containers of its own, so it needs another `Sandbox`: a process
  with an empty environment inside the job. The job only gets signed URLs for its own two files, its
  AWS role can do nothing but write logs, and its network only reaches storage. On Lambda, videos that
  share an environment can only share one if this is tight enough. Otherwise, one at a time.
- **Free renders** are limited per account and per IP address, with one at a time per account and a
  cap on the queue. Failed ones have a limit of their own. An IPv6 address counts as its /56 network, with a
  wider limit for the /48 around it.
  Accounts are free to make, so creating one gets a Turnstile check early in the preview, and at once if a few
  people use up the videos of a day. Until then the limits for everyone hold the cost.
- **Addresses** are stored as a keyed hash and cleared after a day, which is as far as the limits look
  back. File names never leave the browser.
- **Sessions** are cookies that scripts can't read. A request that changes something has to come from our own
  page. Once an account has a sign-in, its API key doesn't open a session on the website and can't delete the
  account, and permanent changes need a recent sign-in.
- **Links** to videos are signed and expire. Ids are random and can't be guessed.

## Copyright

- **Music.** People will upload songs they don't own. Uploads are deleted after three days, videos
  are private links and there is no public gallery. The terms should make the uploader responsible.
  Taking part in the DMCA safe harbor needs a registered agent and a takedown address.
- **Presets.** The pack has around 9,800 presets by hundreds of authors and no formal license. Its
  [LICENSE.md](https://github.com/projectM-visualizer/presets-cream-of-the-crop/blob/master/LICENSE.md)
  says each author theoretically holds full copyright, and assumes public domain because the presets
  have been shared freely for decades. Selling renders made with them is a risk, accepted for
  now. Adding an id to `presets/removed.json` takes one out. A smaller set with permission from
  its authors would remove the question.
- **Textures** come from the texture pack and are in the same position.
- **Preset names** include profanity and worse. Those are shown as "Untitled" and the start of the id,
  by the word list in `src/presets/names.ts`. The code behind the page can still have such words in it.
- **Software.** projectM is LGPL and this repo is AGPL. Running them as a service is fine. x264 is
  GPL. H.264 has a patent pool, whose terms for a paid service need checking.

## Phases

1. **Base**: checks, tests, CI. Done.
2. **Renderer**: pinned image, sandbox, output checks. Done.
3. **Presets**: catalog, filters, screening. Done.
4. **Service**: API, queue, worker, local storage, OpenAPI, llms.txt. Done.
5. **Payments**: credits and Stripe Checkout, behind an interface with a fake for local use. Done.
   A refund or a dispute takes the credits back.
6. **Website and MCP server.** Done.
7. **Preview**: the steps under [Hosting](#hosting), the worker on the desktop, and free credits for everyone. It should be short,
   since the aim is to sell credits soon. Signing in is done. Still needed:
   - [Logs and costs](#logs-and-costs), from the first render on, so that there are numbers to set prices with.
   - On the desktop, a user of its own, rootless Docker and a disk of fixed size. No songs of strangers before that.
   - A setting for the highest quality on offer.
   - A budget alert, and an alarm that turns the function off. A Turnstile check on new accounts can follow in the first days.
   - A test of the loops and samples for flashes and patterns with a proper tool.
   - A test of signing in with real passkeys and Google.
8. **Making a video, done well**, before uploads open:
   - A progress bar that moves smoothly, frames of the video while it renders, and the time left, with the wait in line in it.
   - A notification in the browser when it is done, for those who turn it on.
   - The price and the wait before anyone pays, and a preview of one's own song first.
   - Closing the page halfway and coming back. Failures that say what to do, with the credits back by themselves.
   - All of upload, waiting, watching, downloading and paying on a phone and a computer, also in Safari and Firefox.
9. **Selling credits**:
   - Prices, from what renders cost and how long they take. The benchmark has short clips, so whole songs in each quality first.
   - One simple way to pay at first: Stripe's own checkout page, since the code for it is there. PayPal would need code of
     its own for payments, refunds and disputes. First Stripe's test mode: a purchase, a refund, a dispute and a webhook that comes twice.
   - Sales tax: with Stripe's [Managed Payments](https://docs.stripe.com/payments/managed-payments), Stripe is the seller. It
     registers, files and pays the tax, and handles disputes. It only takes certain digital products, made without a
     person. To ask Stripe: whether credits for rendering videos count, and what it costs. It needs a price that was made in the
     dashboard, with a tax code, where the code now names the amount itself. Stripe's customers can then also ask Stripe for a refund, for up to 60 days,
     so credits that were used have to be dealt with.
   - Before any money is taken: terms that make uploaders responsible for their music, refund rules, a privacy page, a
     takedown address with a registered agent, sales tax, and the checks and the warning for flashes.
   - A lawyer's look at the terms, the presets and the patents on H.264 and HEVC. Until then, consider offering only presets
     whose authors agreed.
   - A daily limit on spending, and a restored backup.

## Decisions

Made:

- The name is Trackmelt, at trackmelt.com. Passkeys only work on one domain, so it stays.
- The preset licensing risk is accepted.
- Free credits in a preview first, then selling them soon after. Prices come after the benchmark.
- Less than $10 a month, and no server: Lambda, DSQL, S3 and CloudFront in us-west-2, and rendering on a desktop. See
  [Hosting](#hosting).

Open:

1. Prices, after the benchmark.
2. A Stripe account, or another seller that handles sales tax. Needed before selling, not for the preview.
3. Whether paid videos use all presets, or only those with permission.
