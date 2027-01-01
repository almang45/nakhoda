import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Cron math is local-time based; pin the zone so results don't depend on the runner's locale.
process.env.TZ = "UTC";
// Run inside a tmux pane, a test (or a process it starts) must not find that pane and change it.
delete process.env.TMUX;
delete process.env.TMUX_PANE;

const mapSrc = fileURLToPath(new URL("../map/src/index.ts", import.meta.url));
const sharedSrc = (file: string): string =>
  fileURLToPath(new URL(`../shared/src/${file}`, import.meta.url));

export default defineConfig({
  resolve: {
    // Resolve the workspace package from source so tests don't depend on a prior `pnpm build`.
    alias: [
      { find: /^@nakhoda\/shared\/paths$/, replacement: sharedSrc("paths.ts") },
      { find: /^@nakhoda\/shared$/, replacement: sharedSrc("index.ts") },
      { find: /^@nakhoda\/map$/, replacement: mapSrc },
    ],
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    restoreMocks: true,
    unstubEnvs: true,
    coverage: {
      provider: "v8",
      // Shared modules are exercised here through the alias above; shared has no test runner.
      include: ["src/**/*.ts", "../shared/src/paths.ts", "../shared/src/keymap.ts"],
      allowExternal: true,
      // Sonar runs from the repo root, so lcov paths must be repo-relative (packages/daemon/src/...).
      reporter: ["text", "text-summary", ["lcov", { projectRoot: "../.." }], "json-summary"],
      reportsDirectory: "coverage",
    },
  },
});
