import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: {
      include: ['src/**/*.ts', 'infra/**/*.ts'],
      // Only wires things together. test/processes and test/render run it.
      exclude: [
        ...['src/main.ts', 'src/server.ts'],
        // test/aws runs them.
        ...['src/aws.ts', 'src/storage/s3.ts', 'src/service/doorbell.ts'],
        // These need an account at AWS.
        ...['infra/aws.ts', 'infra/cloud.ts', 'infra/site.ts', 'infra/stack.ts'],
      ],
      reporter: ['text-summary', 'html'],
      thresholds: { statements: 90, branches: 85, functions: 90, lines: 90 },
    },
    projects: [
      // The first database of each file takes a while to start, and everything does on a busy machine.
      {
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts'],
          testTimeout: 20_000,
          hookTimeout: 30_000,
        },
      },
      // Starts, stops and kills the service as its own process. No Docker either.
      {
        test: {
          name: 'processes',
          include: ['test/processes/**/*.test.ts'],
          testTimeout: 60_000,
          hookTimeout: 20_000,
        },
      },
      // Needs Chrome, but no Docker: the renderer is a fake.
      // Chrome can take over ten seconds to start on a busy CI machine.
      {
        test: {
          name: 'web',
          include: ['test/web/**/*.test.ts'],
          testTimeout: 30_000,
          hookTimeout: 60_000,
          // As long as the pages' own timeout. One second is too short on a busy machine.
          expect: { poll: { timeout: 8000 } },
        },
      },
      // Needs Docker, for something that plays AWS.
      {
        test: {
          name: 'aws',
          include: ['test/aws/**/*.test.ts'],
          testTimeout: 20_000,
          // The first time, it gets the image.
          hookTimeout: 180_000,
        },
      },
      // Needs Docker and the renderer image: pnpm renderer:build
      // Without a GPU, which takes a while on a busy CI machine.
      {
        test: {
          name: 'render',
          include: ['test/render/**/*.test.ts'],
          testTimeout: 180_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
