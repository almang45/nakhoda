import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["test/**/*.test.ts"], environment: "node", restoreMocks: true, testTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "text-summary", ["lcov", { projectRoot: "../.." }], "json-summary"],
      reportsDirectory: "coverage",
    },
  },
});
