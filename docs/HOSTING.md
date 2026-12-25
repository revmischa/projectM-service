# Hosting the page

`infra/` puts the page, its loops and the samples on trackmelt.com, without the API. The page gets `data-soon` on its
`<html>`, and says that it opens soon. [Alchemy](https://alchemy.run) sets it up in AWS. The [plan](PLAN.md) has what
comes after.

## Commands

They use the account that the AWS CLI uses, for example the one of `AWS_PROFILE`, and `DATA_DIR` like the service does.
`dev` gets an address of CloudFront's, and `prod` is trackmelt.com.

| Command                  | What it does                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------- |
| `pnpm site build`        | Puts everything into `dist/site`, laid out like the bucket. Needs no account        |
| `pnpm site preview dev`  | Shows what a deploy would change, and changes nothing                               |
| `pnpm site deploy dev`   | Sends the files, shows the new release, checks it, and then removes withdrawn files |
| `pnpm site check dev`    | Looks at the live site: headers, caching, size, 404s, and a part of a sample        |
| `pnpm site rollback dev` | The last release that passed the check, or the page before it with today's samples  |

A release names a folder for each part of the site, by a hash of its files. A function at CloudFront finds the file for
an address in the current release. Switching changes only that function, takes seconds, and needs no emptying of the cache.

Loops and samples have to be in their `index.json`, or the build leaves them out. Once a release has passed its check, those
of older releases are removed, so what was withdrawn doesn't come back with a rollback. Pages stay.

`prod` can't be deleted: Alchemy refuses any plan that would delete or replace a part of it.

## The first deploy

1. The hosted zone of the domain has to be in the same account. An account on AWS's Free Tier can't have the free plan.
2. `pnpm site preview prod`, then `pnpm site deploy prod`. The certificate and CloudFront take some minutes.
3. Put the site on CloudFront's free plan, with the addresses that the deploy printed and the hosted zone. Until then the
   firewall costs $5 a month and the zone $0.50. An account can have three free plans.

   ```sh
   aws pricing-plan-manager create-subscription --region us-east-1 --plan-family CloudFront --plan-tier FREE \
     --resource-arns "$DISTRIBUTION" "$FIREWALL" "arn:aws:route53:::hostedzone/$ZONE"
   ```

## Costs

| A month                                                  | prod  | dev   |
| -------------------------------------------------------- | ----- | ----- |
| CloudFront, certificate, firewall, DNS, on the free plan | $0.00 | $0.00 |
| S3, $0.023 per GB, the first 5 GB covered by the plan    | $0.00 | cents |
| The key that encrypts Alchemy's state                    | $1.00 | $1.00 |

`dev` has no plan, no firewall and no domain, and stays within what CloudFront always gives for free. Delete it with
`ALCHEMY_STAGE=dev pnpm exec alchemy destroy infra/stack.ts --stage dev` when nobody needs it.

The plan has 100 GB and a million requests a month. AWS sends an email at 50, 80 and 100 GB. More never costs anything.
A first peak of up to three times as much changes nothing that month. Lasting excess is judged over two to three months, and
can make delivery slower.

## What the free plan doesn't allow

Cache and header policies of our own, access logs, a store for the functions, and more than 5 behaviors or 5 firewall
rules. So the functions in `infra/edge/` set the headers and the caching.

## Where the API will go

| Part                                             | Where                                                             | A month     |
| ------------------------------------------------ | ----------------------------------------------------------------- | ----------- |
| Behaviors `/v1/*` and `/mcp` to a Web Function   | `orderedCacheBehaviors` and a second origin in `infra/stack.ts`   | $2.90       |
| A behavior for `/v1/presets/*/source.milk` to S3 | before `/v1/*`                                                    | $0.00       |
| A limit on requests per address                  | a rate-based rule in `Firewall`                                   | in the plan |
| Budget alert by email                            | `AWS.Budgets.Budget`                                              | $0.00       |
| Alarm that turns the function off                | `AWS.CloudWatch.Alarm` on its cost, which starts a small function | $0.10       |
| Logs, kept for 7 days                            | `AWS.Logs.LogGroup`                                               | cents       |

The number of a Web Function's environments can't be set below 2, so `rateLimit: 0` turns it off, and it then answers 429.
Two environments that are busy all day cost about $11. CloudFront passes on `Authorization` only if the cache policy
has it, and the free plan has no policy of ours, so a function has to copy that header under another name.
