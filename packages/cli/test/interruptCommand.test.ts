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

it.each([
  ["stopped", { ok: true, stopped: true }, false],
  ["answered by an older daemon", { ok: true }, false],
  ["refused", { ok: true, stopped: false, reason: "Stop refused, still running" }, true],
])("says what became of an interrupt that was %s", async (_name, value, refused) => {
  reply.value = value;
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  process.argv = ["node", "nakhoda", "interrupt", "kid"];
  await import("../src/index.js");
  await vi.waitFor(() => expect(log.mock.calls.length + error.mock.calls.length).toBeGreaterThan(0));
  expect(error.mock.calls).toEqual(refused ? [["kid: Stop refused, still running"]] : []);
  expect(exit.mock.calls).toEqual(refused ? [[1]] : []);
  if (!refused) expect(log).toHaveBeenCalledWith("Interrupted kid");
});
