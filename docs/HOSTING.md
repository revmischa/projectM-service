# Hosting the page

`infra/` puts the page, its loops and the samples on trackmelt.com, without the API. The page gets `data-soon` on its
`<html>`, and says that it opens soon. [Alchemy](https://alchemy.run) sets it up in AWS. The [plan](PLAN.md) has what
comes after.

## Settings

They come from the environment, and nothing in the repository says where the site is. Everything except `build` stops before
it does anything if one is missing, or if the AWS CLI is set up for another account or region.

| Variable               | What it is                                                   |
| ---------------------- | ------------------------------------------------------------ |
| `SITE_AWS_ACCOUNT_ID`  | The account that the site belongs in, 12 digits              |
| `SITE_AWS_REGION`      | The region of the buckets, for example `us-west-2`           |
| `SITE_PROD_ACCOUNT_ID` | For `dev`, if `prod` is in another account                   |
| `SITE_DEV_ACCOUNT_ID`  | For `prod`, if `dev` is in another account                   |
| `SITE_STATE_DIR`       | For `dev`, a folder to keep [its state](#what-alchemy-knows) |
| `SITE_ALERT_EMAIL`     | Who gets the emails about spending                           |
| `AWS_PROFILE`          | What the AWS CLI uses, or any other way of signing it in     |
| `DATA_DIR`             | The presets, loops and samples, as for the service           |

## Commands

`dev` gets an address of CloudFront's, and `prod` is trackmelt.com. Both show files from [one bucket](#one-bucket-for-both),
so `prod` has to be deployed first.

| Command                  | What it does                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| `pnpm site build`        | Puts everything into `dist/site`, laid out like the bucket. Needs no account               |
| `pnpm site preview dev`  | Shows what a deploy would change, and changes nothing                                      |
| `pnpm site deploy dev`   | Sends the files, shows the new release, checks it, and then removes withdrawn files        |
| `pnpm site check dev`    | Looks at the live site: every file of the page, every loop and sample, headers, size, 404s |
| `pnpm site rollback dev` | Shows the page before this one, with the loops and samples of now                          |
| `pnpm site status dev`   | This month's requests, bytes, errors, and spending by part. Costs $0.01 each time          |
| `pnpm site destroy dev`  | Deletes everything but the files. Refused for `prod`                                       |

A release names a folder for each part of the site, by a hash of its files. A function at CloudFront knows every address
of the current release and finds the file for it. It answers everything else with 404 itself, so S3 isn't asked. A
function can have 10 KB, so of the visuals in the samples it knows only how their ids start. That is enough for about 20
songs. Switching changes only that function, takes seconds, and needs no emptying of the cache. `/release` says which
one is live.

The functions in `infra/edge/` run in CloudFront's own JavaScript, which has no destructuring, spreading or `for … of`. A
test refuses what isn't on [the list](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-javascript-runtime-20.html).

A deploy that stops halfway can be repeated, and sends what isn't in the bucket yet. So can a `destroy`. A long upload
outlasts credentials that the AWS CLI can renew, which those in `AWS_SESSION_TOKEN` are not. If a deploy was killed, Alchemy keeps the stage locked for another minute. On `prod`,
everything stops if trackmelt.com or its www has an A, AAAA or CNAME record that doesn't lead to this site. `prod` can't be
deleted: Alchemy refuses any plan that would delete or replace a part of it.

## One bucket for both

The songs are large, so both stages read them from one bucket, and each file is stored and sent once. It belongs to `prod`.
Folders are named by a hash of their files, so releases of both can be in it side by side.

- **`dev` only adds.** It never replaces or deletes a file, and `pnpm site destroy dev` leaves them all. Bringing `dev` back
  only sends what is new.
- **`prod` cleans up** after each deploy. It removes the loops and samples that neither stage shows or is about to show. The
  stages note that in `stages/dev/` and `stages/prod/`. If the notes of `dev` can't be read, the deploy stops and nothing is
  removed.
- **With two accounts**, set `SITE_DEV_ACCOUNT_ID` for `prod` and `SITE_PROD_ACCOUNT_ID` for `dev`. The policy of the bucket
  then lets the other account read, and add files under names that aren't taken. S3 refuses it everything else, except to
  change its own notes. In one account the policy only has CloudFront, and what `dev` may do is up to these commands.

Don't deploy both at the same moment. If `prod` cleans up just as `dev` begins to send, the check of `dev` can find files
missing. Deploy `dev` again then.

## What Alchemy knows

Alchemy notes what it has made, and changes or deletes only that. For `prod` this is in a bucket of its own, encrypted with a
key for $1 a month, since the API will bring secrets.

For `dev` it is in `SITE_STATE_DIR`, on the computer that deploys it. It has no secrets now, so there is no key. Keep the
folder, and out of the repository. Without it, `pnpm site deploy dev` stops instead of making a second site, and the first
one has to be deleted by hand in the AWS console. Before `dev` gets secrets, it needs an encrypted state again.

## Withdrawing a loop or a sample

Take it out of its `index.json` and deploy with `--allow-fewer`. What isn't in the lists is never sent. The address answers 404 as soon as the
new release is live, and once the release has passed its check, the files are deleted from the bucket. If the other stage
still shows them, they stay for it: deploy `dev` without them first, and then `prod`. A rollback only
changes the page, so it never brings them back. If only loops and samples have changed since the last release that passed,
there is nothing to go back to: fix them and deploy again.

Browsers keep a loop, or a part of a sample, for up to an hour after they got it. Nothing can take it back from there.
After that they ask again.

A deploy that would take away a loop or a sample that is live names it and is refused, and so is a first one without any,
since a wrong `DATA_DIR` looks the same. Add `--allow-fewer` if it is meant, for example to withdraw a loop. `preview` names
them too. Without loops in `DATA_DIR`, the few in the repository are used, so look at the number of loops that it prints.

## The first deploy

1. Set the variables above. The hosted zone of the domain has to be in the same account. An account on AWS's Free Tier can't
   have the free plan.
2. `pnpm site preview prod`, then `pnpm site deploy prod`. The certificate and CloudFront take some minutes. The files are
   there before the site is.
   Don't open the domain before that. A computer that looks it up too early remembers for about 15 minutes that it has no
   address, and the check at the end of the deploy then fails.
3. Put the site on CloudFront's free plan, with the addresses that the deploy printed and the hosted zone. An account can
   have three free plans.

   ```sh
   aws pricing-plan-manager create-subscription --region us-east-1 --plan-family CloudFront --plan-tier FREE \
     --resource-arns "$DISTRIBUTION" "$FIREWALL" "arn:aws:route53:::hostedzone/$ZONE"
   ```
4. Switch on the tags, see [Spending](#spending).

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
- **Without the plan**, as `dev` always is, CloudFront has 1 TB, 10 million requests and 2 million runs of functions a month
  for free, for the whole account. Each request runs up to two functions. After that it is from $0.085 per GB, $1 per
  million requests and $0.10 per million runs, and **nothing stops it**. So the address of `dev` isn't for the public.
- **Requests to S3** come from CloudFront, once for each file and place that asks, and never for an address that the release
  doesn't have.
- **After `pnpm site destroy dev`** nothing of `dev` costs anything. What only `dev` showed goes with the next
  deploy of `prod`.

The plan has 100 GB and a million requests a month. AWS sends an email at 50, 80 and 100 GB. More never costs anything.
A first peak of up to three times as much changes nothing that month. Lasting excess is judged over two to three months, and
can make delivery slower.

## Spending

Everything that can have tags has `app` (`trackmelt`), `stage`, and `part`:

| Part     | What                                                    |
| -------- | ------------------------------------------------------- |
| `page`   | CloudFront, the certificate and the firewall            |
| `media`  | The bucket with the files, for both stages under `prod` |
| `state`  | Alchemy's bucket and its key, only for `prod`           |
| `budget` | The budget                                              |

CloudFront's functions and access controls can't have tags, and the hosted zone isn't made here.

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

## Traffic

CloudFront counts requests, bytes, and the share of 4xx and 5xx answers for every distribution, at no extra cost and also on
the free plan. They are in the [CloudFront console](https://console.aws.amazon.com/cloudfront/v4/home) under **Monitoring**,
and in CloudWatch in `us-east-1`. `pnpm site status <stage>` prints the totals since the first of the month, with errors of
our functions and the spending by part. Who asked for what is not recorded: access logs need a larger plan.

## What the free plan doesn't allow

Cache and header policies of our own, access logs, a store for the functions, and more than 5 behaviors or 5 firewall
rules. So the functions in `infra/edge/` set the headers and the caching.

## Where the API will go

| Part                                                                                  | Where                                                           | A month            |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------ |
| Behaviors `/v1/*` and `/mcp` to the public Web Function, `/v1/back/*` to a second one | `orderedCacheBehaviors` and a second origin in `infra/stack.ts` | $0 to $11.60, idle |
| A behavior for `/videos/*` to S3, with a key group that signs the links               | one more in `orderedCacheBehaviors`                             | $0.00              |
| A limit on requests per address                                                       | a rate-based rule in `Firewall`                                 | in the plan        |
| What turns the public function off                                                    | A small function on a schedule, which looks at its use          | $0.10              |
| Logs, kept for 30 days                                                                | `AWS.Logs.LogGroup`, with the tags above                        | cents              |

An environment with 2 vCPUs and 2 GB that is busy all day costs $5.42 **a day**, from
[Lambda's prices](https://aws.amazon.com/lambda/pricing/): $0.0000276944 per vCPU-second and $0.0000036667 per GB-second. The
lowest maximum that can be set is two of them. Together they are $10.84 a day, or about $325 a month if nothing stops them.

That is a maximum, and not how many always run. Without any traffic, each environment that stays up costs about $2.90 a
month. If AWS keeps two up for each of the two functions, that is $11.60. It is next to nothing if they can sleep. This has
to be measured on `dev`, see the [plan](PLAN.md#hosting) for what follows from it.

**Conditions before the API goes live:**

- the lowest `rateLimit`, which is 100 a second, from its first deploy on,
- and a shut-off that has really turned the function off once, on `dev`. `rateLimit: 0` does that, and it then answers 503.

The page, loops and samples keep coming from S3 in that step, so they stay up while the function is off.

CloudFront passes on `Authorization` only if the cache policy has it, and the free plan has no policy of ours, so a function
has to copy that header under another name.
