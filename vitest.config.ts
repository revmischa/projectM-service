import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: {
      include: ['src/**/*.ts'],
      // Only wires things together. test/render/server.test.ts runs it.
      exclude: ['src/main.ts', 'src/server.ts'],
      reporter: ['text-summary', 'html'],
      thresholds: { statements: 90, branches: 85, functions: 90, lines: 90 },
    },
    projects: [
      { test: { name: 'unit', include: ['test/unit/**/*.test.ts'] } },
      // Needs Chrome, but no Docker: the renderer is a fake.
      // Chrome can take over ten seconds to start on a busy CI machine.
      {
        test: {
          name: 'web',
          include: ['test/web/**/*.test.ts'],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      // Needs Docker and the renderer image: pnpm renderer:build
      { test: { name: 'render', include: ['test/render/**/*.test.ts'], testTimeout: 90_000 } },
    ],
  },
});
