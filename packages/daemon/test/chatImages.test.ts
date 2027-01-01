import fs from "node:fs/promises";
import http, { type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { PhotonImage, initSync } from "@silvia-odwyer/photon/photon_rs.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_CHAT_IMAGES, MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGE_SIDE, type AgentEngine, type Workspace } from "@nakhoda/shared";
import { serialized } from "../src/git/repoLock.js";
import { ENGINE_ADAPTERS } from "../src/engines/index.js";
import type { ChatImage } from "../src/chatImages.js";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));
// Reopening asks the installed claude, which CI does not have.
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions: async () => ({ interactive: [], agents: [], running: new Set<string>() }),
}));

const { ChatRunner, chatImagesRefusal } = await vi.importActual<typeof import("../src/runtime/chatRunner.js")>("../src/runtime/chatRunner.js");
const { ChatImages, MAX_UNSENT_BYTES, UNSENT_IMAGE_MS, UNUSED_IMAGE_MS, imageInfo } = await import("../src/chatImages.js");
const { startServer } = await import("../src/server.js");
type MockChat = InstanceType<typeof import("./runtimeMocks.js").MockChatRunner>;

initSync({ module: await fs.readFile(createRequire(import.meta.url).resolve("@silvia-odwyer/photon/photon_rs_bg.wasm")) });

const SESSION = "11111111-1111-4111-8111-111111111111";

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}
/** With a `data` that is no deflate stream, only the header is valid. */
function png(width = 20, height = 10, data = deflateSync(Buffer.alloc((width + 1) * height))): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 0, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", data), chunk("IEND", Buffer.alloc(0))]);
}
const brokenPng = () => png(20, 10, Buffer.alloc(40, 0x5a));
const jpeg = () => Buffer.from(PhotonImage.new_from_byteslice(png()).get_bytes_jpeg(50));
/** 20x10, one colour, as often as there are frames. */
function gif(frames = 1): Buffer {
  // LZW with a clear code before every two pixels keeps each code at 3 bits; lowest bit first.
  const bits = "001000000".repeat(100) + "101";
  const data = Buffer.from((bits.match(/.{1,8}/g) ?? []).map((byte) => parseInt([...byte].reverse().join(""), 2)));
  const frame = Buffer.concat([Buffer.from("21f904000a0000002c0000000014000a000002", "hex"), Buffer.from([data.length]), data, Buffer.from([0])]);
  return Buffer.concat([Buffer.from("47494638396114000a00800000ff00000000ff", "hex"), ...Array<Buffer>(frames).fill(frame), Buffer.from([0x3b])]);
}
const webp = () => Buffer.from("UklGRkAAAABXRUJQVlA4IDQAAACwAgCdASoUAAoAP3Ggxli0q6ejsAgCkC4JQAAPZAAA/uC5f6TiCkCf/9wf0w/0w01QAAAA", "base64");
const animatedWebp = () =>
  Buffer.from(
    "UklGRoQAAABXRUJQVlA4WAoAAAACAAAAEwAACQAAQU5JTQYAAAAAAPz/AABBTk1GKAAAAAAAAAAAABMAAAkAAOgDAAJWUDhMDwAAAC8TQAIABxDlj/4HIqL/AQBBTk1GKAAAAAAAAAAAABMAAAkAAOgDAABWUDhMDwAAAC8TQAIABxDR/v4HIqL/AQA=",
    "base64"
  );

describe("imageInfo", () => {
  it.each([
    ["image/png", png()],
    ["image/gif", gif()],
    ["image/jpeg", jpeg()],
    ["image/webp", webp()],
    ["image/webp", animatedWebp()],
  ])("tells %s by its bytes", (mediaType, bytes) => {
    expect(imageInfo(bytes)).toEqual({ mediaType, width: 20, height: 10 });
  });

  it("knows nothing else", () => {
    for (const text of ["", "<svg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/>", "%PDF-1.7".padEnd(64)]) expect(imageInfo(Buffer.from(text))).toBeNull();
  });

  it("refuses a GIF with any frame larger than its screen, and one without a frame", () => {
    for (const frame of [0, 1]) {
      const huge = gif(2);
      const at = frame === 0 ? huge.indexOf(0x2c) : huge.lastIndexOf(Buffer.from("2c00000000", "hex"));
      huge.writeUInt16LE(11000, at + 5);
      expect(imageInfo(huge)).toBeNull();
    }
    expect(imageInfo(Buffer.concat([gif().subarray(0, 19), Buffer.from([0x3b]), Buffer.alloc(30)]))).toBeNull();
  });

  it("refuses a WebP that is cut off, and an animation with a frame larger than its canvas", () => {
    // The codec fills the first up, and needs 2 GB for the second.
    expect(imageInfo(webp().subarray(0, 50))).toBeNull();
    const huge = animatedWebp();
    huge.writeUInt32LE(16382 | (16382 << 14), huge.indexOf("VP8L") + 9);
    expect(imageInfo(huge)).toBeNull();
  });
});

describe("chat images", () => {
  let dir: string;
  let server: Awaited<ReturnType<typeof startServer>>;
  let logged: string;

  const folder = () => path.join(dir, "data", "chat-images");
  const files = () => fs.readdir(folder());
  const harness = () => server.harness;
  const chat = () => harness().chat as unknown as MockChat;
  const boot = async () => {
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: path.join(dir, "data") });
  };
  const url = () => `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
  const call = (route: string, init: RequestInit = {}, token = harness().store.getToken()) =>
    fetch(`${url()}${route}`, { ...init, headers: { authorization: `Bearer ${token}` } });
  const post = (bytes: Buffer, token?: string) => call("/api/chat-images", { method: "POST", body: new Uint8Array(bytes) }, token);
  const upload = async (bytes = png()) => ((await (await post(bytes)).json()) as { id: string }).id;
  const send = (ws: string, text: string, images: unknown) =>
    call(`/api/workspaces/${ws}/send`, { method: "POST", body: JSON.stringify({ text, images }) });
  const refusal = async (res: Response) => [res.status, ((await res.json()) as { error: string }).error];
  const open = (engine: AgentEngine = "claude") => harness().createWorkspace({ engine, backend: "chat", cwd: dir });
  const sent = (turn: number) => (chat().turns[turn].opts as { images?: ChatImage[] }).images;
  const prune = () => (harness() as unknown as { pruneImages(): Promise<void> }).pruneImages();
  /** As if it was uploaded, or found unused, too long ago. */
  const age = (file: string, ms: number) => fs.utimes(path.join(folder(), file), new Date(), new Date(Date.now() - ms - 1000));
  const isSent = (id: string) => vi.waitFor(async () => expect((await fs.stat(path.join(folder(), id))).mtimeMs).toBe(0));

  beforeEach(async () => {
    logged = "";
    vi.spyOn(process.stderr, "write").mockImplementation((text) => {
      logged += String(text);
      return true;
    });
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-images-")));
    vi.stubEnv("NAKHODA_TOKEN", "");
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dir, "claude"));
    await boot();
  });
  afterEach(async () => {
    await server.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("stores an upload privately under a generated id, and serves it as what its bytes are", async () => {
    const id = await upload(gif());
    expect(await files()).toEqual([`${id}.unsent`]);
    expect((await fs.stat(path.join(folder(), `${id}.unsent`))).mode & 0o777).toBe(0o600);
    expect((await fs.stat(folder())).mode & 0o777).toBe(0o700);
    const got = await call(`/api/chat-images/${id}`);
    expect([got.status, got.headers.get("content-type"), got.headers.get("x-content-type-options")]).toEqual([200, "image/gif", "nosniff"]);
    expect(got.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await got.arrayBuffer())).toEqual(gif());
    expect((await post(png(), "wrong")).status).toBe(401);
    expect((await call(`/api/chat-images/${id}`, {}, "wrong")).status).toBe(401);
  });

  it("refuses what is no image, too large or too many pixels, and stores nothing", async () => {
    expect(await refusal(await post(Buffer.from("#!/bin/sh\necho not a png".padEnd(64))))).toEqual([400, "The file is not a PNG, JPEG, WebP or GIF image"]);
    expect(await refusal(await post(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`)))).toEqual([400, expect.stringContaining("not a PNG")]);
    expect(await refusal(await post(png(MAX_CHAT_IMAGE_SIDE + 1, 10)))).toEqual([400, expect.stringContaining("3000x3000")]);
    // The daemon answers from the header alone; an unread body could break the connection before fetch has the answer.
    const answer = await new Promise<IncomingMessage>((resolve, reject) => {
      const headers = { authorization: `Bearer ${harness().store.getToken()}`, "content-length": MAX_CHAT_IMAGE_BYTES + 1 };
      const req = http.request(`${url()}/api/chat-images`, { method: "POST", headers }, resolve).on("error", reject);
      req.flushHeaders();
    });
    expect(answer.statusCode).toBe(413);
    answer.destroy();
    await expect(files()).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("takes each type, animated too, and refuses one whose header is right and whose content is not", async () => {
    for (const bytes of [png(), jpeg(), gif(), gif(2), webp(), animatedWebp()]) expect((await post(bytes)).status).toBe(201);
    const stored = await files();
    expect(imageInfo(brokenPng())).toEqual({ mediaType: "image/png", width: 20, height: 10 });
    const damaged = (bytes: Buffer) => Buffer.concat([bytes.subarray(0, 30), Buffer.alloc(bytes.length - 30)]);
    for (const bytes of [brokenPng(), damaged(jpeg()), damaged(gif())]) {
      const [status, error] = await refusal(await post(bytes));
      expect([status, error]).toEqual([400, expect.stringMatching(/damaged|not a PNG/)]);
    }
    expect(await refusal(await post(brokenPng()))).toEqual([400, "The image is damaged, or of a kind that cannot be read"]);
    expect(await files()).toEqual(stored);
  });

  it("takes no more uploads while too many wait to be sent", async () => {
    const ws = await open();
    const id = await upload();
    await fs.truncate(path.join(folder(), `${id}.unsent`), MAX_UNSENT_BYTES);
    expect(await refusal(await post(png()))).toEqual([507, expect.stringContaining("wait to be sent")]);
    // Sent images do not count.
    await new ChatImages(folder()).markSent([id]);
    expect((await post(png())).status).toBe(201);
    expect(ws.messages).toEqual([]);
  });

  it("takes an upload of exactly the limit, over the cap of JSON bodies", async () => {
    expect((await post(Buffer.concat([png(), Buffer.alloc(MAX_CHAT_IMAGE_BYTES - png().length)]))).status).toBe(201);
    expect((await call("/api/workspaces/x/send", { method: "POST", body: " ".repeat(1024 * 1024 + 1) }).then((r) => r.status, () => 413))).toBe(413);
  });

  it("reads no path a client names", async () => {
    await fs.writeFile(path.join(dir, "data", "outside"), png());
    for (const id of ["..%2Foutside", "%2Fetc%2Fpasswd", "a%00b", "outside"]) expect((await call(`/api/chat-images/${id}`)).status).toBe(404);
    const ws = await open();
    for (const images of [["../outside"], "x", [1]]) expect((await send(ws.id, "hi", images)).status).toBe(400);
    expect(chat().turns).toEqual([]);
  });

  it("gives the turn its images, and keeps only their ids in the state", async () => {
    const ws = await open();
    const ids = [await upload(), await upload(jpeg())];
    expect((await send(ws.id, "what is this?", ids)).status).toBe(200);
    expect(chat().turns[0].prompt).toBe("what is this?");
    expect(sent(0)).toEqual([
      { id: ids[0], mediaType: "image/png", bytes: png() },
      { id: ids[1], mediaType: "image/jpeg", bytes: jpeg() },
    ]);
    expect(ws.messages).toEqual([expect.objectContaining({ content: "what is this?", images: ids })]);
    await harness().store.flush();
    expect(await fs.readFile(path.join(dir, "data", "state.json"), "utf8")).not.toContain(png().toString("base64").slice(0, 20));
    expect((await harness().searchTranscripts("images", 5))[0].snippets[0]).toContain("what is this? [images: 2]");
    expect(logged).not.toContain(png().toString("base64").slice(0, 20));
  });

  it("refuses too many and missing images without a trace", async () => {
    const ws = await open();
    const id = await upload();
    expect(await refusal(await send(ws.id, "hi", Array(MAX_CHAT_IMAGES + 1).fill(id)))).toEqual([400, `A message takes at most ${MAX_CHAT_IMAGES} images`]);
    const gone = await send(ws.id, "hi", [id, SESSION]);
    expect([gone.status, await gone.json()]).toEqual([400, { error: "Image 2 is not stored (any more); add it again", code: "image_gone" }]);
    expect([ws.messages, chat().turns]).toEqual([[], []]);
  });

  it("refuses them for a command, a terminal, another engine and the legacy runtime", async () => {
    const id = await upload();
    const ws = await open();
    await harness().updateSettings({ orchestrator: { workspaceId: ws.id } });
    expect(await refusal(await send(ws.id, "/status", [id]))).toEqual([400, expect.stringContaining("takes no images")]);
    const term = await harness().createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
    expect(await refusal(await send(term.id, "hi", [id]))).toEqual([400, expect.stringContaining("not to a terminal")]);
    expect(await refusal(await send((await open("agy")).id, "hi", [id]))).toEqual([400, "Images are not supported on agy"]);
    vi.stubEnv("NAKHODA_CHAT_RUNTIME", "legacy");
    expect(await refusal(await send(ws.id, "hi", [id]))).toEqual([400, expect.stringContaining("legacy chat runtime")]);
    expect(chat().turns).toEqual([]);
  });

  it("keeps the images of a message that has to wait for the running turn", async () => {
    const ws = await open();
    await harness().sendMessage(ws.id, "first");
    const id = await upload();
    // The daemon queues no message: the client sends the same one again.
    expect((await send(ws.id, "second", [id])).status).toBe(409);
    await prune();
    chat().turns[0].cb.onComplete("ok");
    // This one is accepted, and waits for the last turn's process to end.
    let ended = (): void => undefined;
    chat().endLingering.mockImplementationOnce(() => new Promise((resolve) => (ended = resolve)));
    const waiting = send(ws.id, "second", [id]);
    await vi.waitFor(() => expect(chat().endLingering).toHaveBeenCalledTimes(2));
    await prune();
    ended();
    expect((await waiting).status).toBe(200);
    expect(sent(1)?.map((i) => i.id)).toEqual([id]);
  });

  it("deletes uploads that were never sent, after an hour", async () => {
    const [fresh, old] = [await upload(), await upload()];
    await age(`${old}.unsent`, UNSENT_IMAGE_MS);
    await prune();
    expect(await files()).toEqual([`${fresh}.unsent`]);
  });

  it("keeps sent images over a restart, and deletes them a week after nothing names them", async () => {
    const ws = await open();
    const id = await upload();
    await send(ws.id, "", [id]);
    await isSent(id);
    await server.close();
    await boot();
    expect(harness().findWorkspace(ws.id)?.messages[0].images).toEqual([id]);
    expect((await call(`/api/chat-images/${id}`)).status).toBe(200);
    harness().findWorkspace(ws.id)!.messages = [];
    await prune();
    expect((await fs.stat(path.join(folder(), id))).mtimeMs).toBeGreaterThan(0);
    await prune();
    expect(await files()).toEqual([id]);
    await age(id, UNUSED_IMAGE_MS);
    await prune();
    expect(await files()).toEqual([]);
  });

  it("deletes the images of a chat that cannot be reopened as it closes, but not what another names or when the state was not saved", async () => {
    const [first, second] = [await open(), await open()];
    const [own, shared] = [await upload(), await upload()];
    await send(first.id, "look", [own, shared]);
    await send(second.id, "look", [shared]);
    await isSent(own);
    await harness().removeWorkspace(first.id);
    await vi.waitFor(async () => expect(await files()).toEqual([shared]));
    vi.spyOn(harness().store, "flush").mockRejectedValueOnce(new Error("disk full"));
    await harness().removeWorkspace(second.id);
    await vi.waitFor(() => expect(logged).toContain("chat_images_not_deleted"));
    expect(await files()).toEqual([shared]);
  });

  it.each([false, true])("closes a chat while an upload is being decoded, and deletes its images after that unless the daemon has stopped (%s)", async (stopped) => {
    const ws = await open();
    const id = await upload();
    await send(ws.id, "look", [id]);
    await isSent(id);
    let decoded = (): void => undefined;
    const decoding = serialized(folder(), () => new Promise<void>((resolve) => (decoded = resolve)));
    const pruned = vi.spyOn(harness().chatImages, "prune");
    await harness().removeWorkspace(ws.id);
    await vi.waitFor(() => expect(pruned).toHaveBeenCalledWith(expect.anything(), [id]));
    expect(await files()).toEqual([id]);
    if (stopped) harness().stop();
    decoded();
    await decoding;
    await Promise.all(pruned.mock.results.map((r) => r.value as Promise<number>));
    expect(await files()).toEqual(stopped ? [id] : []);
  });

  it("keeps an old upload while a message with it is being sent, and as an unsent one when that is refused", async () => {
    const ws = await open();
    const id = await upload();
    const inner = harness() as unknown as { buildAgentContext(...args: unknown[]): Promise<string> };
    const build = inner.buildAgentContext.bind(harness());
    const context = vi.spyOn(inner, "buildAgentContext");
    await age(`${id}.unsent`, UNSENT_IMAGE_MS);
    context.mockImplementationOnce(async () => {
      await prune();
      throw new Error("no context");
    });
    await expect(harness().sendMessage(ws.id, "look", { images: [id] })).rejects.toThrow("no context");
    expect(await files()).toEqual([`${id}.unsent`]);
    context.mockImplementationOnce(async (...args) => {
      await prune();
      return build(...args);
    });
    await harness().sendMessage(ws.id, "look", { images: [id] });
    await isSent(id);
    expect(ws.messages[0].images).toEqual([id]);
    expect((await call(`/api/chat-images/${id}`)).status).toBe(200);
    // Held no longer.
    const refused = await upload();
    context.mockRejectedValueOnce(new Error("no context"));
    await expect(harness().sendMessage(ws.id, "look", { images: [refused] })).rejects.toThrow();
    await age(`${refused}.unsent`, UNSENT_IMAGE_MS);
    await prune();
    expect(await files()).toEqual([id]);
  });

  it("keeps the images of all chats when it starts without a state, however old they are", async () => {
    const ws = await open();
    const id = await upload();
    await send(ws.id, "look", [id]);
    await isSent(id);
    await server.close();
    const state = path.join(dir, "data", "state.json");
    await fs.rename(state, `${state}.away`);
    await boot();
    await prune();
    expect(await files()).toEqual([id]);
    await server.close();
    await fs.rename(`${state}.away`, state);
    await boot();
    // In use again: a later loss starts a new week.
    await isSent(id);
  });

  it("writes no state when it only looks for unused images, as that could come after the stop", async () => {
    await harness().store.flush();
    const flush = vi.spyOn(harness().store, "flush");
    await prune();
    expect(flush).not.toHaveBeenCalled();
  });

  it("says that a new chat may be needed when a turn fails in a chat with images", async () => {
    const ws = await open();
    await send(ws.id, "hi", undefined);
    chat().turns[0].cb.onError("claude exited with code 1");
    expect(ws.messages.at(-1)?.content).toBe("Error: claude exited with code 1");
    await send(ws.id, "look", [await upload()]);
    chat().turns[1].cb.onError("claude exited with code 1");
    expect(ws.messages.at(-1)?.content).toContain("go on in a new chat");
  });

  it("keeps them with a closed chat, for its reopening, and deletes them once its history goes", async () => {
    await fs.mkdir(path.join(dir, "claude", "projects", "slug"), { recursive: true });
    await fs.writeFile(path.join(dir, "claude", "projects", "slug", `${SESSION}.jsonl`), "{}\n");
    const ws = await open();
    ws.sessionId = SESSION;
    const id = await upload();
    await send(ws.id, "look", [id]);
    chat().turns[0].cb.onComplete("ok");
    expect(await harness().removeWorkspace(ws.id)).toMatchObject({ reopenable: true });
    await prune();
    expect(await files()).toEqual([id]);
    const { workspace: back } = await harness().reopenWorkspace(ws.id);
    expect(back.messages[0].images).toEqual([id]);
    await prune();
    expect(await files()).toEqual([id]);
    await harness().removeWorkspace(back.id);
    harness().store.getState().closed = [];
    await (harness() as unknown as { pruneChats(): Promise<void> }).pruneChats();
    await age(id, UNUSED_IMAGE_MS);
    await prune();
    expect(await files()).toEqual([]);
  });

  it("tells the web UI which engines take none", async () => {
    const families = async () => Object.keys((await harness().getSnapshot()).ops.noChatImages ?? {});
    expect(await families()).toEqual(Object.values(ENGINE_ADAPTERS).filter((a) => !a.chatImages).map((a) => a.family));
    expect(chatImagesRefusal("claude:work")).toBeUndefined();
    vi.stubEnv("NAKHODA_CHAT_RUNTIME", "legacy");
    expect(chatImagesRefusal("claude:work")).toContain("legacy chat runtime");
  });
});

describe("the message on Claude's stdin", () => {
  // Writes the first line it reads to a file, then ends the turn.
  const FAKE = `#!/usr/bin/env node
require("node:readline").createInterface({ input: process.stdin }).once("line", (line) => {
  require("node:fs").writeFileSync(process.env.FAKE_INPUT, line);
  console.log(JSON.stringify({ type: "result", subtype: "success", result: "ok", usage: {} }));
}).on("close", () => process.exit(0));
`;
  const content = async (prompt: string, images?: ChatImage[]): Promise<unknown> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-stdin-"));
    const input = path.join(dir, "input");
    vi.stubEnv("FAKE_INPUT", input);
    try {
      await fs.writeFile(path.join(dir, "claude"), FAKE, { mode: 0o755 });
      const ws = { id: "ws-0000dddd", name: "chat", engine: "claude", backend: "chat", cwd: dir, unread: 0, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, messages: [] } as unknown as Workspace;
      await new Promise<void>((resolve, reject) =>
        new ChatRunner().runTurn(
          ws,
          prompt,
          { socketPath: "/tmp/x.sock", serverUrl: "http://127.0.0.1:1", cliBinDir: dir, onPermissionRequest: () => Promise.reject(new Error("unused")), images },
          { onMessage: () => undefined, onUpdateWorkspace: () => undefined, onComplete: () => resolve(), onInterrupted: reject, onError: reject }
        )
      );
      return (JSON.parse(await fs.readFile(input, "utf8")) as { message: { content: unknown } }).message.content;
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(dir, { recursive: true, force: true });
    }
  };
  // Larger than a pipe's buffer.
  const image = { id: SESSION, mediaType: "image/png", bytes: Buffer.concat([png(), Buffer.alloc(1_000_000, 7)]) };
  const block = { type: "image", source: { type: "base64", media_type: "image/png", data: image.bytes.toString("base64") } };

  it("has the images as blocks before the text, and no empty text", async () => {
    expect(await content("what is this?", [image])).toEqual([block, { type: "text", text: "what is this?" }]);
    expect(await content("", [image])).toEqual([block]);
  });

  it("is plain text without images, as before", async () => {
    expect(await content("hi", [])).toBe("hi");
  });
});
