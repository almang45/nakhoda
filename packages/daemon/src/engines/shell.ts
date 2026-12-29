import type { EngineAdapter } from "./types.js";

export const shellAdapter: EngineAdapter = {
  family: "shell",
  agent: false,
  account: () => undefined,
  accountDir: () => undefined,
  covers: (listed, engine) => listed === engine,
  quota: () => ({ state: "under" }),
};
