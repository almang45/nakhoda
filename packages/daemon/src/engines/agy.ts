import { engineCommand } from "../runtime/engines.js";
import type { EngineAdapter } from "./types.js";

export const agyAdapter: EngineAdapter = {
  family: "agy",
  agent: true,
  account: () => undefined,
  accountDir: () => undefined,
  covers: (listed, engine) => listed === engine,
  // shortcut: agy ranks as free although nobody read its quota; #182 reads it and returns "unknown" without numbers.
  quota: () => ({ state: "under" }),
  launch: {
    env: () => ({}),
    command: (engine) => engineCommand(engine),
    resumeArgs: () => [],
    context: "prompt",
    promptAsArg: false,
    projectMap: false,
  },
  promptSuggestions: false,
  chatImages: false,
};
