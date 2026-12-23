import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: {
      include: ['src/**/*.ts'],
      reporter: ['text-summary', 'html'],
      thresholds: { statements: 90, branches: 85, functions: 90, lines: 90 },
    },
    projects: [
      { test: { name: 'unit', include: ['test/unit/**/*.test.ts'] } },
      // Needs Docker and the renderer image: pnpm renderer:build
      { test: { name: 'render', include: ['test/render/**/*.test.ts'], testTimeout: 90_000 } },
    ],
  },
});
