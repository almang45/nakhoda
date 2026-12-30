import { afterEach, expect, it, vi } from "vitest";

const reply = vi.hoisted((): { value: object } => ({ value: {} }));
vi.mock("../src/socketClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/socketClient.js")>()),
  request: async () => reply.value,
}));

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.resetModules();
});

it.each([
  [{ queued: true }, /^Queued for lead: it is busy/],
  [{ queued: false }, /^Sent to lead$/],
  [{ reply: "done" }, /^done$/],
])("send prints %o as what happened to the message", async (value, printed) => {
  reply.value = value;
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  process.argv = ["node", "nakhoda", "send", "lead", "go on"];
  await import("../src/index.js");
  await vi.waitFor(() => expect(log.mock.calls.flat().join("\n")).toMatch(printed));
});
