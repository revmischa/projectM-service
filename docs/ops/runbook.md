# Trackmelt operations runbook

How to keep [trackmelt.com](https://trackmelt.com) up. [Hosting](../HOSTING.md) explains how it is built, and
[Operations](../OPERATIONS.md) how to run the service. This page has what to do, and in what order.

## What runs

| Part                                | Where                                          | Since      |
| ----------------------------------- | ---------------------------------------------- | ---------- |
| The page, loops and 21 sample songs | CloudFront on the free plan, files in S3       | 2026-12-25 |
| A test stage with the same files    | CloudFront, at an address that isn't given out | 2026-12-25 |
| Accounts, uploads and videos        | Two functions, a database and a bucket at AWS  | 2026-12-31 |
| Rendering                           | A virtual machine on the owner's desktop       | 2026-12-31 |
| Payments                            | Not online yet, see the [plan](../PLAN.md)     |            |

## Access

The settings are in the environment and never in this repository, see [Hosting](../HOSTING.md#settings). The operator has
them in private notes, with `SITE_STATE_DIR` for `dev`. Only the operator deploys, so two deploys never run at once.

## Who decides

The owner decides about:

- anything new in AWS, anything that costs more, and a larger plan,
- opening uploads, accounts or payments,
- terms, privacy and which songs are shown.

Songs and loops only go up after they passed the flash check. `site-data` has the lists of those, and nothing else is
deployed from.

## Health

```sh
curl -s https://trackmelt.com/release   # the id of the release
pnpm site check prod                    # every file, header and 404
pnpm site status prod                   # requests, errors and spending this month, for $0.01
```

Good is: `check` passes, function errors are 0, and 5xx stays at 0%. Some 4xx are normal, from scans for other people's
software.

## Releasing

1. Merge with green CI, and take `master`.
2. Make a copy of the lists in `site-data` and point `DATA_DIR` at it, so they can't change during the upload.
3. `pnpm site preview dev`. A change of the page only updates `Request`. Anything that is deleted or replaced needs a reason.
4. `pnpm site deploy dev`, then look at the page and play a song, at the size of a desktop and of a phone.
5. The same for `prod`. Then watch `/release` and the page for 15 minutes.

Go by the exit code of a deploy. Its last lines can look fine when the check failed.

## Opening the service

Merge the change that sets `hasApi` for `prod` only after the owner's yes. From then on, every deploy of `prod` opens it. The owner
is needed for steps 2 and 3, so they should be at the desktop.

1. `pnpm site preview prod`, then `pnpm site deploy prod`. The first deploy with the service runs twice: it makes the database and the
   functions, and then sends visitors to them. In between, the page is open already, and what it asks for isn't there yet. By the parts
   it took on `dev`, that is some minutes.
2. AWS sends an email to `SITE_ALERT_EMAIL`. Until somebody opens its link, no alert arrives. Then send a test alert.
3. Set up the worker for `prod`, see [Operations](../OPERATIONS.md#rendering-on-another-machine). Its token exists since step 1. Put it
   from the Parameter Store into a file that only its owner can read, and nowhere else.
4. Look at the limits, the firewall, the watcher's log after its first clean-up, a sign-in, and one video from start to end. Only then
   tell anyone.

## Closing it again

1. Turn visitors off: in AWS Lambda, set the rate limit of the endpoint of `trackmelt-prod-public` to 0. The watcher and later deploys
   leave it so.
2. `pnpm site rollback prod` shows the release before. Right after the opening, that is the page that says it opens soon. After later
   deploys, it is an open page whose requests fail.
3. Videos that wait are still made. To stop those too, do the same with `trackmelt-prod-back`.

Deploying the code from before isn't a way: it would delete the database and the bucket, so Alchemy refuses. If the opening itself fails,
both functions are off, and the open page stays. A rollback then tries both functions once more, and turns them off again if they still fail.

To open it, set the rate limits back to 100 and deploy.

## When something is wrong

| What                               | Do                                                                                                                                                                                                        |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The page is broken after a release | `pnpm site rollback prod`. It needs no upload, and the songs stay. Tried on `dev` on 2026-12-25. If only loops or songs changed since the last release that passed, it refuses: fix them and deploy again |
| A song or loop must go             | Take it out of its list, then deploy `dev` and after that `prod` with `--allow-fewer`, see [Hosting](../HOSTING.md#withdrawing-a-loop-or-a-sample)                                                        |
| The name isn't found               | Compare `dig @1.1.1.1 trackmelt.com` with the local answer. A computer can remember for 15 minutes that there was none                                                                                    |
| Everything answers 403 or 5xx      | `pnpm site check prod`, then AWS's health page. Don't change the bucket or its policy by hand                                                                                                             |
| A deploy stopped halfway           | Run it again. It sends what is missing                                                                                                                                                                    |
| The free plan is nearly used up    | Tell the owner. Nothing gets charged, but delivery can get slower                                                                                                                                         |
| `dev` says its state is not here   | Find the folder of `SITE_STATE_DIR`. Without it, `dev` has to be deleted by hand. `prod` isn't affected                                                                                                   |
