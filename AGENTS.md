# Working in this repo

`pnpm check` is the gate. It runs lint, types and unit tests in a few seconds, needs no network,
Docker or credentials, and is exactly what CI runs. Run it before every commit.

## Layout

| Path          | What                         |
| ------------- | ---------------------------- |
| `src/render/` | What to render and how       |
| `test/unit/`  | Fast tests, mirroring `src/` |

## Conventions

- Node 24 runs the TypeScript directly. There is no build step, so imports end in `.ts` and syntax
  that needs compiling (enums, parameter properties, namespaces) is a type error.
- Validate anything from outside with a zod schema at the boundary, then trust the type.
- Uploads are hostile input. Never build a shell string: pass argument arrays to `spawn`.
- Coverage thresholds are in `vitest.config.ts`. Raise coverage, don't lower the threshold.
- Keep pull requests small, and update the docs in the same change.
- This repo is public. No secrets, account ids or personal details.
