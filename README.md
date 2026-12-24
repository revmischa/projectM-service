# projectM service

Upload an audio file, get back a video of [projectM](https://github.com/projectM-visualizer/projectm)
visualizing it.

This is being rebuilt from scratch. The 2024 prototype (a Rust Lambda deployed with CDK) is in the
git history before this commit.

## Development

Needs Node 24 and pnpm (`corepack enable`).

```shell
pnpm install
pnpm check   # lint, types and unit tests; CI runs the same command
pnpm fix     # apply formatting and safe lint fixes
```

Conventions for people and coding agents are in [AGENTS.md](AGENTS.md).

## License

GPL-3.0, see [LICENSE](LICENSE).
