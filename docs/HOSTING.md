# Hosting the page

`infra/` puts the page, its loops, the samples and [the API](#the-api) on trackmelt.com. A stage without `hasApi` in
`infra/stage.ts` only has the page, which then gets `data-soon` on its `<html>` and says that it opens soon. [Alchemy](https://alchemy.run) sets it up in AWS. The [plan](PLAN.md) has what
comes after.

## Settings

They come from the environment, and nothing in the repository says where the site is. Everything except `build` stops before
it does anything if one is missing, or if the AWS CLI is set up for another account or region.

| Variable               | What it is                                                      |
| ---------------------- | --------------------------------------------------------------- |
| `SITE_AWS_ACCOUNT_ID`  | The account that the site belongs in, 12 digits                 |
| `SITE_AWS_REGION`      | The region of the buckets, for example `us-west-2`              |
| `SITE_PROD_ACCOUNT_ID` | For `dev`, if `prod` is in another account                      |
| `SITE_DEV_ACCOUNT_ID`  | For `prod`, if `dev` is in another account                      |
| `SITE_STATE_DIR`       | For `dev`, a folder to keep [its state](#what-alchemy-knows)    |
| `SITE_ALERT_EMAIL`     | Who gets the emails about spending and alarms                   |
| `SITE_CONTACT_EMAIL`   | For `prod`, who gets [the mail](#mail) to contact@trackmelt.com |
| `AWS_PROFILE`          | What the AWS CLI uses, or any other way of signing it in        |
| `DATA_DIR`             | The presets, loops and samples, as for the service              |

## Commands

`dev` gets an address of CloudFront's, and `prod` is trackmelt.com. Both show files from [one bucket](#one-bucket-for-both),
so `prod` has to be deployed first.

| Command                  | What it does                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| `pnpm site build [prod]` | Puts everything into `dist/site`, laid out like the bucket. Needs no account               |
| `pnpm site preview dev`  | Shows what a deploy would change, and changes nothing                                      |
| `pnpm site deploy dev`   | Sends the files, shows the new release, checks it, and then removes withdrawn files        |
| `pnpm site check dev`    | Looks at the live site: every file of the page, every loop and sample, headers, size, 404s |
| `pnpm site rollback dev` | Shows the page before this one, with the loops and samples of now                          |
| `pnpm site status dev`   | This month's requests, bytes, errors, and spending by part. Costs $0.01 each time          |
| `pnpm site destroy dev`  | Deletes everything but the files. Refused for `prod`                                       |

A release names a folder for each part of the site, by a hash of its files. A function at CloudFront knows every address
of the current release and finds the file for it. It answers everything else with 404 itself, so S3 isn't asked. A
function can have 10 KB, so of the visuals in the samples it knows only how their ids start. That is enough for about 21
songs. For a stage with an API, a release has the picture and the source of every visual, and S3 says which don't exist. Switching changes only that function, takes seconds, and needs no emptying of the cache. `/release` says which
one is live.

The functions in `infra/edge/` run in CloudFront's own JavaScript, which has no destructuring, spreading or `for … of`. A
test refuses what isn't on [the list](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-javascript-runtime-20.html).

A deploy that stops halfway can be repeated, and sends what isn't in the bucket yet. So can a `destroy`. A long upload
outlasts credentials that the AWS CLI can renew, which those in `AWS_SESSION_TOKEN` are not. If a deploy was killed, Alchemy keeps the stage locked for another minute. On `prod`,
everything stops if trackmelt.com or its www has an A, AAAA or CNAME record that doesn't lead to this site. `prod` can't be
deleted: Alchemy refuses any plan that would delete or replace a part of it.

## One bucket for both

The songs of the samples are large, so both stages read the page, the presets, the loops and the samples from one bucket, and
each file is stored and sent once. It belongs to `prod`. Songs and videos of customers are never in it. They have
[a bucket for each stage](#the-api).

Folders are named by a hash of their files, so releases of both can be in it side by side.

- **`dev` only adds.** It never replaces or deletes a file, and `pnpm site destroy dev` leaves them all. Bringing `dev` back
  only sends what is new.
- **`prod` cleans up** after each deploy. It removes the loops and samples that neither stage shows or is about to show. The
  stages note that in `stages/dev/` and `stages/prod/`. If the notes of `dev` can't be read, the deploy stops and nothing is
  removed.
- **With two accounts**, set `SITE_DEV_ACCOUNT_ID` for `prod` and `SITE_PROD_ACCOUNT_ID` for `dev`. The policy of the bucket
  then lets the other account read, and add files under names that aren't taken. S3 refuses it everything else, except to
  change its own notes. In one account the policy only has CloudFront, and what `dev` may do is up to these commands.

**Once `dev` has a release with all visuals, deploy `prod` only from code that knows those**, which is any that has `hasAllPresets` in
`infra/release.ts`. Older code can't read what `dev` shows, and only finds out at the clean-up, when the new release is live already. Newer
code looks first, and stops before it changes anything.

Don't deploy both at the same moment. If `prod` cleans up just as `dev` begins to send, the check of `dev` can find files
missing. Deploy `dev` again then.

## What Alchemy knows

Alchemy notes what it has made, and changes or deletes only that. For `prod` this is in a bucket of its own, encrypted with a
key for $1 a month.

For `dev` it is in `SITE_STATE_DIR`, on the computer that deploys it. It has [no secrets](#secrets), so there is no key. Keep the
folder, and out of the repository. Without it, `pnpm site deploy dev` stops instead of making a second site, and the first
one has to be deleted by hand in the AWS console.

## Withdrawing a loop or a sample

Take it out of its `index.json` and deploy with `--allow-fewer`. What isn't in the lists is never sent. The address answers 404 as soon as the
new release is live, and once the release has passed its check, the files are deleted from the bucket. If the other stage
still shows them, they stay for it: deploy `dev` without them first, and then `prod`. A rollback only
changes the page, so it never brings them back. If only loops and samples have changed since the last release that passed,
there is nothing to go back to: fix them and deploy again.

A visual goes the same way, with its id in `presets/removed.json` and not in an `index.json`. Its picture and source are in
the releases of stages with an API, so here too, deploy `dev` first and then `prod`, or they stay in the bucket.

Browsers keep a loop, or a part of a sample, for up to an hour after they got it. Nothing can take it back from there.
After that they ask again.

A deploy that would take away a loop or a sample that is live names it and is refused, one with fewer visuals too, and so is a first one without any,
since a wrong `DATA_DIR` looks the same. Add `--allow-fewer` if it is meant, for example to withdraw a loop. `preview` names
them too. Without loops in `DATA_DIR`, the few in the repository are used, so look at the number of loops that it prints.

## The first deploy

1. Set the variables above. The hosted zone of the domain has to be in the same account. An account on AWS's Free Tier can't
   have the free plan.
2. Before the first deploy of a stage with `hasApi` in `infra/stage.ts`, make Alchemy's bucket for code. There is one for the whole
   account, so this is only needed once. Without it, the deploy stops before it makes anything.

   ```sh
   pnpm exec alchemy provider aws bootstrap --aws-profile "$AWS_PROFILE" --region "$SITE_AWS_REGION"
   ```
3. `pnpm site preview prod`, then `pnpm site deploy prod`. The certificate and CloudFront take some minutes. The files are
   there before the site is.
   Don't open the domain before that. A computer that looks it up too early remembers for about 15 minutes that it has no
   address, and the check at the end of the deploy then fails.
4. Put the site on CloudFront's free plan, with the addresses that the deploy printed and the hosted zone. An account can
   have three free plans.

   ```sh
   aws pricing-plan-manager create-subscription --region us-east-1 --plan-family CloudFront --plan-tier FREE \
     --resource-arns "$DISTRIBUTION" "$FIREWALL" "arn:aws:route53:::hostedzone/$ZONE"
   ```

   For `dev`, leave out the hosted zone. AWS doesn't delete a distribution that has a plan, so before `pnpm site destroy dev`, end
   it with `aws pricing-plan-manager cancel-subscription`. A free one ends at once.
5. Switch on the tags, see [Spending](#spending).

## Costs

| A month                                   | prod, on the plan | prod, before it     | dev              |
| ----------------------------------------- | ----------------- | ------------------- | ---------------- |
| CloudFront                                | $0.00             | $0.00, see below    | $0.00, see below |
| Firewall                                  | $0.00             | $5.00, and requests | none             |
| Hosted zone, which is there already       | $0.00             | $0.50, and requests | none             |
| Certificate, budget, CloudFront's metrics | $0.00             | $0.00               | $0.00            |
| Files in S3, $0.023 per GB                | 5 GB for free     | $0.023 per GB       | in prod's bucket |
| Requests to S3, $0.0004 per 1,000         | cents             | cents               | cents            |
| The key that encrypts Alchemy's state     | $1.00             | $1.00               | none             |
| `pnpm site status`, each time             | $0.01             | $0.01               | $0.01            |

- **Files.** A song of four minutes has about 3 GB, in all its sizes together. Ten of them come to 30 GB, or $0.69, and $0.58
  on the plan. `dev` adds only what `prod` doesn't have.
- **The key** gets new material each year. That adds $1 a month after the first year, and $1 after the second, up to $3.
- **Before the plan**, the firewall also costs $0.60 per million requests.
- **Without the plan**, CloudFront has 1 TB, 10 million requests and 2 million runs of functions a month
  for free, for the whole account. Each request runs up to two functions. After that it is from $0.085 per GB, $1 per
  million requests and $0.10 per million runs, and **nothing stops it**. So put `dev` on a free plan too, and still don't give its address to the public.
- **Requests to S3** come from CloudFront, once for each file and place that asks, and never for an address that the release
  doesn't have.
- **After `pnpm site destroy dev`** nothing of `dev` costs anything, and its database, videos and secrets are gone. What only `dev` showed goes with the next
  deploy of `prod`.

The plan has 100 GB and a million requests a month. AWS sends an email at 50, 80 and 100 GB. More costs nothing extra.
A first peak of up to three times as much changes nothing that month. Lasting excess is judged over two to three months, and
can make delivery slower, and AWS then recommends a larger plan. Our own limit is 10 GB a day, which used up
every day would come to about 300 GB a month. It is enough to watch each video of a full day once in 720p, or about half of them in 1080p.
In 4K, one of 4 minutes took 1.2 GB, and the longest can take up to 1.7 GB. So there are at most 3 a day, see `MAX_4K_PER_DAY` in the [README](../README.md#previews).

## Spending

Everything that can have tags has `app` (`trackmelt`), `stage`, and `part`:

| Part     | What                                                    |
| -------- | ------------------------------------------------------- |
| `page`   | CloudFront, the certificate and the firewall            |
| `media`  | The bucket with the files, for both stages under `prod` |
| `state`  | Alchemy's bucket and its key, only for `prod`           |
| `budget` | The budget                                              |
| `api`    | The database, the queue and the alarms                  |
| `videos` | The bucket with songs and videos of customers           |
| `mail`   | The mail to contact@trackmelt.com                       |

CloudFront's functions, access controls and keys can't have tags, and the hosted zone isn't made here. Alchemy can't give
any to the function that watches the cost, which is free, nor to its schedule and the role of that.

**Tags have to be switched on once**, by someone who can open Billing in the account that pays. In an organization that is
its management account.

1. Wait until the tags show up there, up to 24 hours after the first deploy.
2. In [Billing and Cost Management](https://console.aws.amazon.com/costmanagement/), under **Cost allocation tags**, select
   `app`, `stage` and `part`, and choose **Activate**. The spending shows them within another 24 hours.
3. **Backfill tags** on the same page adds them to what was spent since the first deploy.

Each stage has a budget. It sends an email when everything with `app` = `trackmelt`, both stages together, has cost more
than $10, $20, $30, $40 and $50 in a month, before credits. With both stages up, each email comes twice. **Until the tags are
switched on, it counts nothing and sends nothing.** AWS adds up spending with a delay of up to a day, and a budget only
tells. It stops nothing.

## Mail

Only on `prod`, since `dev` has no domain. Mail to contact@trackmelt.com goes to `SITE_CONTACT_EMAIL`, and to no other address
at the domain. AWS (SES) takes it in and puts it into a bucket of its own, where it is deleted after 30 days. A function then
passes it on.

- **It comes from contact@trackmelt.com**, with the address of the writer as the name, since nobody else may send in the name of
  their domain. An answer goes to the writer, from the mailbox that it is written in. The name starts with "Not verified" if the
  mail surely isn't from the domain that it says, and is "unknown sender" if there is no clear address to answer to.
- **Spam is passed on too**, for the mailbox to sort out. Of a mail with a virus, with a header over 256 KB, or one that AWS refuses to send, only a note
  arrives, with the name of the file in the bucket.
- **If the function fails**, Lambda tries twice more. The mail stays in the bucket either way.
- New accounts at SES may only write to addresses that they have confirmed, and `SITE_CONTACT_EMAIL` has to be one of them:
  `aws sesv2 create-email-identity --email-identity <address>` sends a mail with a link.
- An account has only one set of rules for mail in use in each region. A deploy puts ours in place of any other.

The first deploy adds three records to the domain that show AWS whose it is. Until AWS has seen them, which takes some minutes,
mail bounces. It costs $0.10 for each thousand mails in, and the same for each thousand out. Large ones cost more: $0.09 for each thousand
pieces of 256 KB in, and $0.12 for each GB out.

## Traffic

CloudFront counts requests, bytes, and the share of 4xx and 5xx answers for every distribution, at no extra cost and also on
the free plan. They are in the [CloudFront console](https://console.aws.amazon.com/cloudfront/v4/home) under **Monitoring**,
and in CloudWatch in `us-east-1`. `pnpm site status <stage>` prints the totals since the first of the month, with errors of
our functions and the spending by part. Who asked for what is not recorded: access logs need a larger plan, and
the firewall only counts, without samples of requests.

## What the free plan doesn't allow

Cache and header policies of our own, access logs, a store for the functions, and more than 5 behaviors or 5 firewall
rules. So the functions in `infra/edge/` set the headers and the caching.

Of rules for the firewall, it takes one that counts by address over five minutes. Tried on `dev` in December 2026, it refuses every
one that compares text or a length, so none can be for a path. A change with such a rule fails, and so does putting a site on the plan
that has one already.

## The API

The service runs twice, with the same code: one function for visitors, and one for the worker, payments and
the watcher. So a rush on the first doesn't stop videos in the making.

| What                          | How it is set up                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Functions                     | Two Lambda Web Functions, each with two copies at most and a [role of its own](#rights-of-the-two-functions). Only CloudFront can call them                                                                                                                                                                                                                                     |
| `/v1/back/*`                  | Goes to the back, and `/v1/*` and `/mcp` go to the one for visitors. With `/videos/*` and the default, those are the five rules that the plan has. Nothing is cached                                                                                                                                                                                                            |
| Database                      | A cluster of Aurora DSQL. That of `prod` can't be deleted                                                                                                                                                                                                                                                                                                                       |
| Songs and videos of customers | A bucket for each stage. The service deletes what its database doesn't know, so with a common one, `dev` would delete the videos of `prod`                                                                                                                                                                                                                                      |
| `/videos/*`                   | Only shows videos, only from that bucket, and only with a link that the service signed. Nothing is cached. The link also has the name for saving a video. CloudFront keeps that from S3, so `infra/edge/name.js` puts it into the answer                                                                                                                                        |
| Uploads                       | Go through the same rule, to `/videos/upload/`, with a link that is signed for one name and size and ends after 5 minutes. An upload that has begun by then may take longer. `infra/edge/customer.js` takes only a file of that size, and keeps every header from S3 that could make it refuse the file, since S3 charges for that too. Nobody gets a link to S3 but the worker |
| Queue                         | Keeps a message for an hour, since what it was about is in the database                                                                                                                                                                                                                                                                                                         |
| Listener                      | A role that can receive and delete messages of this one queue. Only the back can take it, and hands it to the worker for an hour each time                                                                                                                                                                                                                                      |
| Alerts                        | A topic that sends emails. **AWS sends one with a link first, and nothing else arrives before somebody opens that**                                                                                                                                                                                                                                                             |
| Watcher                       | Turns the service off before it costs too much, see [below](#the-limit-on-cost)                                                                                                                                                                                                                                                                                                 |

The firewall blocks an address with a plain 403 while it sends more than 3000 requests in five minutes, for the page,
the service and videos together. A tab with five videos in the making sends 450, the worker about 150, and a player one each time
someone moves around in a video. The service has a limit of its own of 600 in a minute, and says why, but each copy of it counts by
itself. AWS takes up to some minutes to notice, and counts only roughly. Outside the plan,
[a firewall costs](https://aws.amazon.com/waf/pricing/) $5 a month and $1 for each rule, and from February 2027 $7.30 a month whatever its
rules. Both are by the hour, with $0.60 per million requests on top, so `dev` costs cents until it is on the plan.

`infra/functions.ts` has the settings of the service, and the limits for everyone together. `PROXIES` is 2: CloudFront adds the
visitor to `X-Forwarded-For`, and Lambda adds CloudFront. What a visitor puts there itself comes before both and doesn't count.
Before a second person uses a stage, look whether a request with a made-up address still counts for the real one.

### A deploy

`pnpm site deploy` does this, one after the other. It stops at the first that fails, and can be repeated.

1. Makes the [secrets](#secrets) that are missing.
2. Puts the service into `dist/api`, as it is in this checkout, with its packages and the list of presets from `DATA_DIR`.
3. The first time only: makes the database, the roles and everything else, but sends nobody to the functions. Like step 6, it
   tries once more if AWS refuses something.
4. Gives each function a login of its own to the database, linked to its role.
5. `pnpm tables` updates the tables and gives both logins their rights. This and the step before are the only ones that sign in as `admin`.
6. The back, and then the function for visitors. Each deploy makes a new version of both, also with the same commit. One that is
   turned off stays off. If AWS refuses something, it tries once more: CloudFront doesn't take a change to the site while one of
   its origins or functions changes.
7. Asks both through the site, and directly, which has to fail, for five minutes at most. If an answer is still wrong, or step 6
   has failed twice, the deploy fails, and the last version that passed gets all visitors again. It first gives itself its rights to the tables, with its own
   `pnpm tables` from the package that Lambda has. As long as none has ever passed, both functions are turned off instead, and the next
   deploy turns them on to try again.

`/trackmelt/<stage>/passed` in the Parameter Store has the versions that passed last.

**If a function is off during a deploy, deploy again once it is on.** Nobody could check its new version, and the watcher turns it on at
midnight in UTC all the same. The deploy says so when that happens.

**A change to the tables may only add something.** The version before keeps running on the new tables until step 6, and again after a
step 7 that failed. What is no longer used goes one release later. The same goes for the rights that `pnpm tables` takes away.

In step 7, the watcher's token has to arrive in `Authorization`. AWS's docs differ on that: the policy that is used here passes
on [every header but `Host`](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-managed-origin-request-policies.html), while the page about
[Web Functions](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-lambda-web.html) asks for a cache policy, and the free
plan has none of ours. If it doesn't arrive, a function at CloudFront has to copy it to another name.

`pnpm site rollback` goes back to the page before, but takes the service from this checkout. To go back with the service, check out its
commit and deploy that. The order is the same, and `pnpm tables` of an older version leaves newer tables as they are.

### Secrets

The first deploy makes them and puts them into AWS's Parameter Store, encrypted, as `/trackmelt/<stage>/secrets/<name>`. Later ones
leave them as they are. Alchemy only knows their names, so they are neither in what a deploy prints nor in its state. The
service has to read them there when it starts: as settings of a function, anyone who can look at the function could read
them, and Alchemy would note them. Standard parameters are free.

Each function gets the right to read its own, and no others. `SECRETS_OF` in `infra/secrets.ts` has the list:

| Secret                  | Visitors | Videos and payments | What else reads it                             |
| ----------------------- | -------- | ------------------- | ---------------------------------------------- |
| `LINK_SECRET`           | yes      | yes                 |                                                |
| `DOWNLOADS_PRIVATE_KEY` | yes      | yes                 | A deploy, for the public key that goes with it |
| `WORKER_TOKEN`          |          | yes                 | Whoever sets up the worker                     |
| `OPERATOR_TOKEN`        |          | yes                 | The watcher                                    |

To change one, delete its parameter and deploy again. With a new `DOWNLOADS_PRIVATE_KEY`, links to videos from before stop working.
The worker needs the new `WORKER_TOKEN` too. To read it:

```sh
aws ssm get-parameter --with-decryption --name /trackmelt/dev/secrets/WORKER_TOKEN --query Parameter.Value --output text
```

### The limit on cost

`infra/watcher/` is a small function that runs every five minutes. It asks CloudWatch what the two functions of the service have
used since midnight in UTC, and multiplies that with [Lambda's prices](https://aws.amazon.com/lambda/pricing/). It goes by the names `trackmelt-<stage>-public` and
`trackmelt-<stage>-back`. If it can't find one of them, it has nothing to limit, so that sets off the alarm.

It adds what the database has cost, at [$8 for a million DPUs](https://aws.amazon.com/rds/aurora/dsql/pricing/), to both, since AWS doesn't say which of them used
it. So the three together stay below $3 a day. Visitors reach their limit first. By then,
their use of the database can have taken up to about half of the $2 for videos and payments.

To the visitors, it also adds each song that arrives in the bucket. A link can be used more than once, and S3 has no free count of its
requests. So S3 sends a message to the queue `trackmelt-<stage>-uploads` for each one. Nobody reads it, but AWS counts what it gets.

| When                                | Visitors, $1 a day                                 | Videos and payments, $2 a day |
| ----------------------------------- | -------------------------------------------------- | ----------------------------- |
| Half of it is used                  | An email, and the service stops giving free videos | An email                      |
| All of it is used                   | Off, with an email                                 | Off, with an email            |
| The first run after midnight in UTC | On again, but only once in 30 days                 | On again                      |

- **Off** is a `rateLimit` of 0, and the function then answers 503. It needs nothing of the service for that, and does it
  before everything else.
- **How long it takes**, tried on `dev` with a tiny limit: visitors got a 503 one second after the watcher had decided, and the page and
  the back went on. Before that come up to five minutes until its next run, and AWS's numbers are some minutes old. So a day
  can cost more than the limit.
- **The second time in 30 days**, visitors stay off until a person looks at it and turns them on: in AWS Lambda, set the rate limit of the
  endpoint of `trackmelt-<stage>-public` to 100. The email says so. The count then starts again. Videos and payments always come back.
- **On again** took five seconds from the watcher's run to the first answer. Over a real midnight, visitors were back within five
  minutes, with nobody doing anything.
- **Memory counts at its peak** of the day. AWS bills what is used at each moment, so the bill is a bit lower.
- **A deploy** leaves a function off that is turned off. If one is turned on by hand on a day that is used up, the next run turns it
  off again.
- **Don't deploy around midnight in UTC** on a day when one is off. If the watcher turns it on in the middle of the deploy, that turns it
  off again, and it stays off like one that was turned off by hand.
- **By hand**: a function that you turn off stays off, until you turn it on.
- **Its notes** are in the parameter `/trackmelt/<stage>/watcher`, which a deploy never touches.
- **Once an hour** it also asks the service to clean up, and sends an email if that hasn't worked for three hours.

### Alarms

| Alarm            | When                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------ |
| `WatcherFails`   | It failed in two of three runs. Until it works, nothing limits the cost              |
| `WatcherStopped` | It hasn't run for 15 minutes                                                         |
| `NoWorker`       | No worker has listened to the queue for 15 minutes. On `dev`, that is so without one |
| `WorkWaits`      | A message is 15 minutes old. A worker listens, but doesn't take it                   |
| `RendersFail`    | Three times in an hour, a render crashed or failed through no fault of the song      |
| `MailFails`      | The function that passes on mail failed. The mail is still in its bucket             |

For `RendersFail`, songs that take too long to decode count too, but only once an hour for each account: one such song is a bad file, and
several from different people are not.

Each sends an email when it starts and when it is over, except `MailFails`, which only shows in CloudWatch. Ten alarms are free in an
account. Both stages with the API have eleven, which is $0.10 a month.

### What it costs

| A month                                                           | About                                                        |
| ----------------------------------------------------------------- | ------------------------------------------------------------ |
| DSQL, the first 100,000 units and 1 GB of all accounts together   | $0.00, then $8 a million and $0.33 a GB                      |
| SQS, with one worker                                              | $0.00, about 130,000 of a million free                       |
| The watcher, its schedule, its emails and five alarms             | $0.00, within what is free                                   |
| Two functions, without visitors                                   | $0.00 if they sleep, up to $11.60 if AWS keeps all copies up |
| The code of the functions, 33 MB for each commit that is deployed | less than $0.01                                              |
| Logs of the functions, kept for 30 days                           | cents                                                        |
| Parameters, key for links, roles                                  | $0.00                                                        |
| Videos and songs                                                  | $0.023 per GB                                                |

## Rights of the two functions

Neither has more than this, besides writing its log. The bucket is the one for customers. Both may only read their own secrets, and
the key that decrypts those is AWS's own, which works for whoever may read the parameter and for nothing else.

| What                                | Visitors                         | Videos and payments                         |
| ----------------------------------- | -------------------------------- | ------------------------------------------- |
| `uploads/*`                         | read, write, delete              | read, write, delete                         |
| `videos/*`                          | read, delete                     | read, write, delete                         |
| `database-name`                     | nothing                          | read, write                                 |
| The list of the bucket              | yes                              | yes                                         |
| The database, by a login of its own | `dsql:DbConnect` to this cluster | the same                                    |
| The queue                           | send                             | send, and `sts:AssumeRole` for the listener |
| [Secrets](#secrets)                 | its two                          | all four                                    |

The service notes in `database-name` whose files these are. No rule deletes it, and CloudFront can't read it.

## What the functions can cost

An environment with 2 vCPUs and 2 GB that is busy all day costs $5.42 **a day**, from
[Lambda's prices](https://aws.amazon.com/lambda/pricing/): $0.0000276944 per vCPU-second and $0.0000036667 per GB-second. The
lowest maximum that can be set is two of them. Together they are $10.84 a day, or about $325 a month if nothing stops them.

That is a maximum. Measured on `dev`: AWS starts two environments for the first request, and both are gone five to six minutes after the
last one. That is about $0.0009 each time for one function, and nothing while nobody is there. The hourly clean-up comes to about
$0.65 a month.

**Tried on `dev` before `prod` gets the API:** [the shut-off](#the-limit-on-cost) has turned a function off, a request with a made-up
`X-Forwarded-For` has counted for the real address, and both start in 2 to 2.5 seconds, of the 10 that Lambda gives them. Still to
try: a second person, also with an IPv6 address.

The page, loops and samples come from S3, so they stay up while the functions are off.
