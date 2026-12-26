# Working in this repo

`pnpm check` is the gate. It runs lint, types and unit tests in under a minute, needs no network,
Docker or credentials, and is what CI runs first. Run it before every commit.

After touching:

- `src/server.ts`, the worker or migrations, run `pnpm test:processes`. It starts, stops and kills the real
  service, without Docker, and takes under two minutes.
- `public/` or the API, run `pnpm test:web`.
- `src/storage/s3.ts` or `src/service/doorbell.ts`, run `pnpm test:aws`. It needs Docker, but no account at AWS.
- `renderer/` or `src/render/`, run `pnpm test:render` (about 20 seconds once the image is built).

## Layout

| Path                 | What                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------- |
| `renderer/`          | The container image that renders                                                       |
| `public/`            | The website: plain HTML, CSS and modules, no build. `stage.js` is what moves behind it |
| `src/api/`           | HTTP routes, MCP tools, schemas for OpenAPI, `llms.txt`. No logic                      |
| `src/payments/`      | Selling credits: Stripe, and a fake for local use                                      |
| `src/presets/`       | Preset catalog: ids, filters, seeded random picks, blocklists                          |
| `presets/`           | Blocklists                                                                             |
| `src/render/`        | What to render and how                                                                 |
| `src/service/`       | Accounts, sign-in, limits, credits, render queue, worker. All queries in `store.ts`    |
| `src/storage/`       | Where files live: `LocalStorage` in a folder, `S3Storage` in a bucket, not in use yet  |
| `infra/`             | The page on AWS without the API, see `docs/HOSTING.md`. `edge/` runs at CloudFront     |
| `src/server.ts`      | Wires everything together, `main.ts` starts it                                         |
| `src/worker-main.ts` | A worker on another machine. `src/api/worker.ts` is the service's end of it            |
| `test/postgres.ts`   | A real Postgres server for tests, from npm. It refuses to run as root                  |
| `test/processes/`    | Runs the service as its own process: overlap, stop, kill, restart                      |
| `test/render/`       | Slow tests that render real videos                                                     |
| `test/web/`          | Browser tests of the website, with a fake renderer                                     |
| `test/aws/`          | S3 and SQS, with a stand-in for AWS                                                    |
| `test/unit/`         | Fast tests, mirroring `src/`                                                           |
| `worker-vm/`         | A virtual machine for the worker on a personal computer                                |

## Conventions

- Node 24 runs the TypeScript directly. There is no build step, so imports end in `.ts` and syntax
  that needs compiling (enums, parameter properties, namespaces) is a type error.
- Validate anything from outside with a zod schema at the boundary, then trust the type.
- Uploads are hostile input. Never build a shell string: pass argument arrays to `spawn`.
- Media tools only touch uploads through a `Sandbox`: no network, read-only root, always a timeout.
- A finished render isn't trusted until `verify.ts` has checked it. The tools can exit 0 and still
  write a broken file.
- A new or changed route needs its schema in `src/api/schemas.ts`. Update `llms.ts` if agents would do
  something differently.
- In `public/app.js`, text goes into the page as text. Never `innerHTML`: preset and file names are
  untrusted. The content security policy blocks inline scripts and styles.
- A worker only changes a render that it owns. Every update of a running render goes through
  `Store.#updateOwned`, and a false answer means that another worker has it now.
- Looking something up and then changing the database because of it goes in one `store.transaction`, or two
  requests at once both get through. It may run several times, so files, other servers and logs wait until after it.
- Two transactions only notice each other if they change the same row. One that counts something and adds to it,
  or that relies on a row it doesn't change, takes a `store.lock` first. `races.test.ts` runs them at the same time.
- SQL has to work in Postgres and in Aurora DSQL: no sequences, triggers, savepoints or `SKIP LOCKED`, and at most
  3000 changed rows per transaction. `migrations.ts` has the rules for tables. A new table also goes into the list
  in `backup.ts`.
- Credits only move through `Store.addCredits` with a unique reference, so nothing is charged or
  refunded twice.
- The website goes by a cookie, everyone else by an API key. A request that changes something with the cookie
  has to pass `checkOrigin`, and only `src/api/session.ts` gives out cookies.
- What can't be undone in an account with a sign-in goes through `SignIn.checkConfirmed`. With the cookie, it
  also goes through `checkShown`, since another tab may have opened a different account. Moving older
  accounts into it compares the account in the same way.
- Tests sign in with `authenticator.ts` and `provider.ts` in `test/unit/service/`. They never contact Google.
- Log what happens with `Log`, after the transaction, since that can run twice. Never a key, cookie, link, address or the name
  of a file. `request-log.test.ts` looks for them.
- Coverage thresholds are in `vitest.config.ts`. Raise coverage, don't lower the threshold.
- Apart from health checks, only what has shown who it is may set `isExempt`. It skips the limits on downloads.
- Keep pull requests small, and update the docs in the same change.
- This repo is public. No secrets, account ids or personal details.

## Renderer notes

- The plugin plays a preset directory in name order. `renderVideo` numbers the files, which is how a
  recorded preset sequence can be rendered again.
- Two renders of the same job are not identical. projectM picks colors and transitions at random and
  has no seed for them. Order and timing are exact.
- `xvfb-run` isn't needed. The image renders through surfaceless EGL, on the CPU or an NVIDIA GPU.
- `renderer/patches/` holds fixes that aren't upstream yet. Each `COPY` says what it is for.
