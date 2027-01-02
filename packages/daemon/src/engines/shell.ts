import { engineCommand } from "../runtime/engines.js";
import type { EngineAdapter } from "./types.js";

export const shellAdapter: EngineAdapter = {
  family: "shell",
  agent: false,
  account: () => undefined,
  accountDir: () => undefined,
  covers: (listed, engine) => listed === engine,
  quota: () => ({ state: "under" }),
  launch: {
    env: () => ({}),
    command: (engine) => engineCommand(engine),
    resumeArgs: () => [],
    context: "none",
    promptAsArg: false,
    projectMap: false,
  },
  promptSuggestions: false,
  chatImages: false,
};
