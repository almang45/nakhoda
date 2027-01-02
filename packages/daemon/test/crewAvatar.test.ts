import fs from "node:fs/promises";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { PhotonImage, initSync } from "@silvia-odwyer/photon/photon_rs.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewMember } from "@nakhoda/shared";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({
  OpsManager: (await import("./runtimeMocks.js")).MockOpsManager,
}));

/** What each image worker was given. */
const workerInputs: unknown[] = [];
vi.mock("node:worker_threads", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:worker_threads")>();
  class Worker extends original.Worker {
    constructor(...args: ConstructorParameters<typeof original.Worker>) {
      super(...args);
      workerInputs.push(args[1]?.workerData);
    }
  }
  return { ...original, Worker };
});

const { startServer } = await import("../src/server.js");
const { CrewAvatars, encodeAvatar, imageSize } = await import("../src/crewAvatar.js");

type Rgb = [number, number, number];
const RED: Rgb = [255, 0, 0];
const GREEN: Rgb = [0, 255, 0];
const BLUE: Rgb = [0, 0, 255];

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

function makePng(width: number, height: number, colour: (x: number, y: number) => Rgb, extra: Buffer[] = []): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Array.from({ length: height }, (_, y) => Buffer.from([0, ...Array.from({ length: width }, (_unused, x) => colour(x, y)).flat()]));
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), ...extra, chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}

function chunkTypes(png: Buffer): string[] {
  const types: string[] = [];
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) types.push(png.toString("latin1", at + 4, at + 8));
  return types;
}

/** The header of a picture this large; nothing after it is valid, so accepting it would fail in another way. */
function pngHeader(width: number, height: number): Buffer {
  const png = makePng(1, 1, () => RED);
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

function riffChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(type, "latin1");
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, Buffer.alloc(data.length % 2)]);
}

const webp = (...chunks: Buffer[]): Buffer => riffChunk("RIFF", Buffer.concat([Buffer.from("WEBP"), ...chunks]));

function vp8x(width: number, height: number): Buffer {
  const data = Buffer.alloc(10);
  data.writeUIntLE(width - 1, 4, 3);
  data.writeUIntLE(height - 1, 7, 3);
  return riffChunk("VP8X", data);
}

/** Only a header: nothing to decode follows it. */
function vp8(width: number, height: number): Buffer {
  const data = Buffer.alloc(10);
  data.writeUInt16LE(width, 6);
  data.writeUInt16LE(height, 8);
  return riffChunk("VP8 ", data);
}

/** A whole frame of one colour: five one-symbol codes, so a pixel takes no bits at any size. */
function vp8l(width: number, height: number): Buffer {
  const data = Buffer.alloc(14);
  data[0] = 0x2f;
  data.writeUInt32LE((width - 1) | ((height - 1) << 14), 1);
  data.set([0x88, 0x88, 0x08], 5);
  return riffChunk("VP8L", data);
}

const twoColours = makePng(48, 48, (x) => (x < 24 ? RED : BLUE));

beforeAll(async () => {
  const wasm = createRequire(import.meta.url).resolve("@silvia-odwyer/photon/photon_rs_bg.wasm");
  initSync({ module: await fs.readFile(wasm) });
});

/** RGB of a pixel of the encoder's output. */
function pixel(png: Buffer, x: number, y: number): number[] {
  const image = PhotonImage.new_from_byteslice(png);
  const at = (y * image.get_width() + x) * 4;
  return [...image.get_raw_pixels().subarray(at, at + 3)];
}

describe("imageSize", () => {
  it("reads the size of each format from its bytes", () => {
    const image = PhotonImage.new_from_byteslice(makePng(20, 12, () => RED));
    for (const bytes of [image.get_bytes(), image.get_bytes_jpeg(90), image.get_bytes_webp()]) {
      expect(imageSize(Buffer.from(bytes))).toEqual({ width: 20, height: 12 });
    }
  });

  it("reads the lossy and extended WebP headers", () => {
    expect(imageSize(webp(vp8(300, 200)))).toEqual({ width: 300, height: 200 });
    // An odd chunk before the frame is padded.
    expect(imageSize(webp(vp8x(300, 200), riffChunk("ICCP", Buffer.alloc(3)), vp8(300, 200)))).toEqual({ width: 300, height: 200 });
  });

  it("refuses a WebP whose frames differ from its canvas, and one without a still frame", () => {
    expect(imageSize(webp(vp8x(64, 64), vp8(16383, 16383)))).toBeNull();
    expect(imageSize(webp(vp8x(64, 64), vp8l(64, 65)))).toBeNull();
    expect(imageSize(webp(vp8x(64, 64), vp8l(64, 64), vp8l(16383, 16383)))).toBeNull();
    expect(imageSize(webp(vp8x(64, 64), riffChunk("ANMF", Buffer.alloc(16)), vp8l(64, 64)))).toBeNull();
    expect(imageSize(webp(vp8x(64, 64), riffChunk("EXIF", Buffer.alloc(16))))).toBeNull();
    // A frame header cut off by the end of the file.
    expect(imageSize(webp(vp8x(64, 64), vp8(64, 64).subarray(0, 12)))).toBeNull();
  });

  it("answers null for a JPEG without a size and for other files", () => {
    expect(imageSize(Buffer.concat([Buffer.from("ffd8ffe00004", "hex"), Buffer.alloc(60)]))).toBeNull();
    expect(imageSize(Buffer.from("GIF89a".padEnd(60, " ")))).toBeNull();
    expect(imageSize(Buffer.from("89504e47", "hex"))).toBeNull();
  });
});

describe("encodeAvatar", () => {
  it("gives a 128x128 PNG with hard edges and without metadata", async () => {
    const text = chunk("tEXt", Buffer.from("Comment\0secret-place"));
    const exif = chunk("eXIf", Buffer.from("MM\0*secret-place"));
    const source = makePng(48, 48, (x) => (x < 24 ? RED : BLUE), [text, exif]);
    expect(chunkTypes(source)).toContain("eXIf");
    const png = await encodeAvatar(source);
    expect(imageSize(png)).toEqual({ width: 128, height: 128 });
    expect(new Set(chunkTypes(png))).toEqual(new Set(["IHDR", "IDAT", "IEND"]));
    expect(png.includes("secret-place")).toBe(false);
    // Nearest-neighbour: no blended column between the two colours.
    expect(pixel(png, 63, 64)).toEqual(RED);
    expect(pixel(png, 64, 64)).toEqual(BLUE);
  });

  it("takes JPEG and WebP", async () => {
    const image = PhotonImage.new_from_byteslice(twoColours);
    for (const bytes of [image.get_bytes_jpeg(90), image.get_bytes_webp()]) {
      expect(imageSize(await encodeAvatar(Buffer.from(bytes)))).toEqual({ width: 128, height: 128 });
    }
  });

  it("keeps the centre square of a wide picture", async () => {
    const png = await encodeAvatar(makePng(90, 30, (x) => [RED, GREEN, BLUE][Math.floor(x / 30)]));
    for (const x of [0, 64, 127]) expect(pixel(png, x, 64)).toEqual(GREEN);
  });

  it("refuses a picture over the limits before it decodes it", async () => {
    await expect(encodeAvatar(pngHeader(4097, 10))).rejects.toThrow("4096x4096");
    await expect(encodeAvatar(pngHeader(10, 4097))).rejects.toThrow("4096x4096");
    await expect(encodeAvatar(pngHeader(0, 10))).rejects.toThrow("4096x4096");
    await expect(encodeAvatar(Buffer.concat([twoColours, Buffer.alloc(4 * 1024 * 1024)]))).rejects.toThrow("4 MiB");
  });

  it("refuses a small WebP canvas around a large frame before it decodes it", async () => {
    // The same file with a frame of the canvas size is fine, so only the size is what is refused.
    expect(imageSize(await encodeAvatar(webp(vp8x(64, 64), vp8l(64, 64))))).toEqual({ width: 128, height: 128 });
    await expect(encodeAvatar(webp(vp8x(64, 64), vp8l(4097, 4097)))).rejects.toThrow("still PNG, JPEG or WebP");
  });

  it("does not hand compressed PNG metadata to the codec", async () => {
    const packed = deflateSync(Buffer.alloc(1000));
    const extra = [
      chunk("iCCP", Buffer.concat([Buffer.from("x\0\0"), packed])),
      chunk("zTXt", Buffer.concat([Buffer.from("x\0\0"), packed])),
      chunk("iTXt", Buffer.concat([Buffer.from("x\0\x01\0\0\0"), packed])),
    ];
    const source = makePng(16, 16, () => RED, extra);
    const png = await encodeAvatar(source);
    expect(pixel(png, 64, 64)).toEqual(RED);
    const { bytes } = workerInputs.at(-1) as { bytes: Buffer };
    expect(chunkTypes(Buffer.from(bytes))).toEqual(["IHDR", "IDAT", "IEND"]);
  });

  it("keeps the palette and transparency of a PNG", async () => {
    const source = makePng(1, 1, () => RED);
    const header = Buffer.from(source.subarray(16, 29));
    header[9] = 3;
    const indexed = Buffer.concat([
      source.subarray(0, 8),
      chunk("IHDR", header),
      chunk("PLTE", Buffer.from(BLUE)),
      chunk("tRNS", Buffer.from([0])),
      chunk("IDAT", deflateSync(Buffer.from([0, 0]))),
      chunk("IEND", Buffer.alloc(0)),
    ]);
    const image = PhotonImage.new_from_byteslice(await encodeAvatar(indexed));
    expect([...image.get_raw_pixels().subarray(0, 4)]).toEqual([...BLUE, 0]);
  });

  it("refuses a damaged picture", async () => {
    await expect(encodeAvatar(twoColours.subarray(0, 60))).rejects.toThrow("damaged");
  });
});

describe("crew avatar API", () => {
  let dir: string;
  let server: Awaited<ReturnType<typeof startServer>>;
  let url: string;
  const file = (): string => path.join(dir, "avatars", "crew-concierge.png");
  const call = (method: string, body?: Buffer, headers: Record<string, string> = {}, id = "crew-concierge"): Promise<Response> =>
    fetch(`${url}/api/crew/${id}/avatar`, {
      method,
      body: body && new Uint8Array(body),
      headers: { authorization: `Bearer ${server.harness.store.getToken()}`, ...headers },
    });
  const member = (): CrewMember => server.harness.store.getState().crew[0];

  beforeEach(async () => {
    vi.stubEnv("NAKHODA_TOKEN", "");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-avatar-"));
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    url = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("stores, serves, replaces and deletes a picture", async () => {
    expect((await call("GET")).status).toBe(404);

    const put = await call("PUT", twoColours);
    expect(put.status).toBe(200);
    const saved = (await put.json()) as CrewMember;
    expect(saved.avatar).toBe("crew-concierge.png");
    expect(saved.avatarVersion).toMatch(/^[0-9a-f]{16}$/);
    // Written through a temp file, of which nothing is left.
    expect(await fs.readdir(path.dirname(file()))).toEqual(["crew-concierge.png"]);

    const got = await call("GET");
    expect(got.headers.get("content-type")).toBe("image/png");
    expect(got.headers.get("cache-control")).toBe("private, no-cache");
    expect(Buffer.from(await got.arrayBuffer()).equals(await fs.readFile(file()))).toBe(true);
    const etag = got.headers.get("etag") ?? "";
    expect(etag).toBe(`"${saved.avatarVersion}"`);
    expect((await call("GET", undefined, { "if-none-match": etag })).status).toBe(304);

    await call("PUT", makePng(8, 8, () => GREEN));
    expect(member().avatarVersion).not.toBe(saved.avatarVersion);
    expect((await call("GET", undefined, { "if-none-match": etag })).status).toBe(200);

    expect((await call("DELETE")).status).toBe(200);
    await expect(fs.stat(file())).rejects.toMatchObject({ code: "ENOENT" });
    expect(member()).not.toHaveProperty("avatar");
    expect(member()).not.toHaveProperty("avatarVersion");
    expect((await call("GET")).status).toBe(404);
  });

  it("refuses a renamed non-image and keeps the current picture", async () => {
    await call("PUT", twoColours);
    const before = member().avatarVersion;
    const res = await call("PUT", Buffer.from("<script>alert(1)</script>".padEnd(80)), { "content-type": "image/png" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("PNG, JPEG or WebP");
    expect(member().avatarVersion).toBe(before);
    expect((await call("GET")).status).toBe(200);
  });

  it("refuses a body over 4 MiB", async () => {
    // The daemon answers without reading the rest, so the client may see the closed connection instead.
    const status = await call("PUT", Buffer.alloc(4 * 1024 * 1024 + 1)).then((r) => r.status, () => 413);
    expect(status).toBe(413);
    expect(member()).not.toHaveProperty("avatar");
  });

  it("refuses path traversal in the id, unknown members and callers without the token", async () => {
    await fs.writeFile(path.join(dir, "outside.png"), twoColours);
    for (const id of ["..%2Foutside", "..%2F..%2Foutside", "%2Fetc%2Fpasswd", "a%00b"]) {
      for (const method of ["GET", "PUT", "DELETE"]) {
        expect((await call(method, method === "PUT" ? twoColours : undefined, {}, id)).status).toBe(400);
      }
    }
    expect(await fs.readFile(path.join(dir, "outside.png"))).toEqual(twoColours);
    expect(() => CrewAvatars.fileName("../x")).toThrow("Invalid crew id");
    expect((await call("PUT", twoColours, {}, "crew-nobody")).status).toBe(404);
    expect((await call("GET", undefined, { authorization: "Bearer wrong" })).status).toBe(401);
  });

  it("does not let a crew edit name a file", async () => {
    const res = await fetch(`${url}/api/crew/crew-concierge`, {
      method: "PATCH",
      body: JSON.stringify({ avatar: "../token" }),
      headers: { authorization: `Bearer ${server.harness.store.getToken()}` },
    });
    expect(res.status).toBe(400);
  });

  it("deletes the picture with its crew member, also one that is still being stored", async () => {
    const storing = call("PUT", twoColours);
    await vi.waitFor(() => expect(server.harness.removeCrew("crew-concierge")).toBe(true));
    await storing;
    await vi.waitFor(() => expect(fs.stat(file())).rejects.toMatchObject({ code: "ENOENT" }));
  });
});
