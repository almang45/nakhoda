import { afterEach, expect, it, vi } from "vitest";

const reply = vi.hoisted((): { value: unknown } => ({ value: undefined }));
vi.mock("../src/socketClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/socketClient.js")>()),
  request: vi.fn(async () => reply.value),
}));

const { argv } = process;
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
  vi.resetModules();
});

const sched = { id: "s1", name: "Nightly" };
it.each([
  ["run", { ...sched, lastStatus: "error", lastError: "Login is being closed" }, "Run of s1 (Nightly) failed: Login is being closed"],
  ["run", { ...sched, lastStatus: "running" }, undefined],
  ["pause", { ...sched, lastStatus: "error", lastError: "an older run" }, undefined],
])("says whether schedule %s worked: %j", async (sub, value, refused) => {
  reply.value = value;
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  process.argv = ["node", "nakhoda", "schedule", sub, "s1"];
  await import("../src/index.js");
  await vi.waitFor(() => expect(log.mock.calls.length + error.mock.calls.length).toBeGreaterThan(0));
  expect(error.mock.calls).toEqual(refused ? [[refused]] : []);
  expect(exit.mock.calls).toEqual(refused ? [[1]] : []);
  expect(log).toHaveBeenCalledTimes(refused ? 0 : 1);
});
