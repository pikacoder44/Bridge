import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["{lib,components}/**/*.test.ts"],
    coverage: {
      // Components are covered by the browser tests in e2e, which this does not measure.
      include: ["lib/**/*.ts"],
      exclude: ["**/*.test.ts"],
      reporter: ["text"],
      // A little below what the tests reached when this was added, to catch a real drop.
      thresholds: { statements: 87, branches: 80, functions: 86, lines: 91 },
    },
  },
});
