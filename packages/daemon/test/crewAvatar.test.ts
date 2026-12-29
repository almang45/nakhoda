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
    const webp = (type: string): Buffer => {
      const bytes = Buffer.alloc(40);
      bytes.write("RIFF", 0, "latin1");
      bytes.write(`WEBP${type}`, 8, "latin1");
      return bytes;
    };
    const lossy = webp("VP8 ");
    lossy.writeUInt16LE(300, 26);
    lossy.writeUInt16LE(200, 28);
    expect(imageSize(lossy)).toEqual({ width: 300, height: 200 });
    const extended = webp("VP8X");
    extended.writeUIntLE(5000 - 1, 24, 3);
    extended.writeUIntLE(100 - 1, 27, 3);
    expect(imageSize(extended)).toEqual({ width: 5000, height: 100 });
    expect(imageSize(webp("ICCP"))).toBeNull();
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
