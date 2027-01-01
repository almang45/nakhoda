import crypto from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { ValidationError } from "./runtime/engines.js";
import { readRegularBytes, writeFileAtomic } from "./safeFs.js";

export const MAX_AVATAR_BYTES = 4 * 1024 * 1024;
const MAX_AVATAR_SIDE = 4096;
const AVATAR_SIDE = 128;
const CODEC_TIMEOUT_MS = 20_000;
const CREW_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const PNG_PIXEL_CHUNKS = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);

export interface Size {
  width: number;
  height: number;
}

function jpegSize(bytes: Buffer): Size | null {
  let at = 2;
  while (at + 9 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1];
    // A fill byte before the marker.
    if (marker === 0xff) {
      at++;
      continue;
    }
    // SOF0-SOF15 carry the size; C4, C8 and CC are other segments in the same range.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    }
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return null;
}

/** The codec decodes a frame at the frame's own size but reports the canvas size, so every size in the file must agree. */
export function webpSize(bytes: Buffer, start = 12): Size | null {
  let canvas: Size | null = null;
  let frame: Size | null = null;
  for (let at = start; at + 8 <= bytes.length; ) {
    const type = bytes.toString("latin1", at, at + 4);
    const length = bytes.readUInt32LE(at + 4);
    const data = bytes.subarray(at + 8, at + 8 + length);
    let size: Size | null = null;
    if (type === "ANMF") return null;
    if (type === "VP8X" && data.length >= 10) {
      size = { width: data.readUIntLE(4, 3) + 1, height: data.readUIntLE(7, 3) + 1 };
    } else if (type === "VP8 " && data.length >= 10) {
      size = frame = { width: data.readUInt16LE(6) & 0x3fff, height: data.readUInt16LE(8) & 0x3fff };
    } else if (type === "VP8L" && data.length >= 5) {
      const bits = data.readUInt32LE(1);
      size = frame = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    canvas ??= size;
    if (size && canvas && (size.width !== canvas.width || size.height !== canvas.height)) return null;
    // Chunks are padded to an even length.
    at += 8 + length + (length % 2);
  }
  return frame;
}

const isPng = (bytes: Buffer): boolean => bytes.subarray(0, 8).equals(PNG_SIGNATURE);

/** Only the chunks that hold pixels: the codec inflates an iCCP profile without a limit, 0.5 MB into about 1 GB. */
function pngPixelChunks(bytes: Buffer): Buffer {
  const kept: Buffer[] = [PNG_SIGNATURE];
  for (let at = 8; at + 8 <= bytes.length; ) {
    const end = at + 12 + bytes.readUInt32BE(at);
    if (PNG_PIXEL_CHUNKS.has(bytes.toString("latin1", at + 4, at + 8))) kept.push(bytes.subarray(at, end));
    at = end;
  }
  return Buffer.concat(kept);
}

/** Size from the headers of a PNG, JPEG or still WebP, told apart by their bytes; null for anything else. */
export function imageSize(bytes: Buffer): Size | null {
  if (bytes.length < 30) return null;
  if (isPng(bytes) && bytes.toString("latin1", 12, 16) === "IHDR") {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegSize(bytes);
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return webpSize(bytes);
  return null;
}

/** The installed package, else the folder the desktop app ships its wasm in (a compiled sidecar has no node_modules). */
function codecDir(): string {
  try {
    return path.dirname(createRequire(import.meta.url).resolve("@silvia-odwyer/photon/photon_rs.js"));
  } catch {
    const bundled = process.env.NAKHODA_MAP_WASM_DIR;
    if (bundled) return bundled;
    throw new Error("Image codec not found: @silvia-odwyer/photon is not installed and NAKHODA_MAP_WASM_DIR is not set");
  }
}

// Source text, not a file: the compiled sidecar cannot start a worker from a module inside itself.
// A picture is cropped to its centre square, then scaled; pixels alone reach the encoder, so no metadata does.
// With side 0 it is only decoded, and the answer is empty.
const CODEC = `
const { readFileSync } = require("node:fs");
const { parentPort, workerData } = require("node:worker_threads");
const { dir, glue, bytes, width, height, side } = workerData;
import(glue).then((photon) => {
  photon.initSync({ module: readFileSync(dir + "/photon_rs_bg.wasm") });
  let png = null;
  try {
    let image = photon.PhotonImage.new_from_byteslice(bytes);
    if (image.get_width() === width && image.get_height() === height) {
      if (side === 0) return parentPort.postMessage(new Uint8Array());
      if (width !== height) {
        const square = Math.min(width, height);
        const x = (width - square) >> 1;
        const y = (height - square) >> 1;
        image = photon.crop(image, x, y, x + square, y + square);
      }
      png = photon.resize(image, side, side, photon.SamplingFilter.Nearest).get_bytes();
    }
  } catch {
    // The codec traps on a damaged picture; null says so.
  }
  parentPort.postMessage(png);
});
`;

/**
 * In a worker: a large picture takes up to half a second and 260 MB, which ends with the worker instead of blocking
 * the daemon and staying in its memory. Null for a picture the codec cannot read. The caller has checked `size`.
 */
async function runCodec(bytes: Buffer, size: Size, side: number): Promise<Uint8Array | null> {
  const dir = codecDir();
  const glue = pathToFileURL(path.join(dir, "photon_rs.js")).href;
  const workerData = { dir, glue, bytes: isPng(bytes) ? pngPixelChunks(bytes) : bytes, ...size, side };
  const worker = new Worker(CODEC, { eval: true, workerData });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<Uint8Array | null>((resolve, reject) => {
      timer = setTimeout(() => reject(new ValidationError("The picture took too long to decode")), CODEC_TIMEOUT_MS);
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`Image worker exited with code ${code}`)));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

/** Whether the codec can read a PNG, JPEG, GIF or WebP of this size; of an animation it reads the first frame. */
export const isReadable = async (bytes: Buffer, size: Size): Promise<boolean> => (await runCodec(bytes, size, 0)) !== null;

/** Checks an uploaded picture and re-encodes it as a 128x128 PNG. */
export async function encodeAvatar(bytes: Buffer): Promise<Buffer> {
  if (bytes.length > MAX_AVATAR_BYTES) throw new ValidationError("The picture must be at most 4 MiB");
  const size = imageSize(bytes);
  if (!size) throw new ValidationError("The picture must be a still PNG, JPEG or WebP image");
  const { width, height } = size;
  if (width < 1 || height < 1 || width > MAX_AVATAR_SIDE || height > MAX_AVATAR_SIDE) {
    throw new ValidationError(`The picture must be at most ${MAX_AVATAR_SIDE}x${MAX_AVATAR_SIDE} pixels`);
  }
  const png = await runCodec(bytes, size, AVATAR_SIDE);
  if (!png) throw new ValidationError("The picture is damaged and could not be read");
  return Buffer.from(png);
}

/** Names a picture's content; the ETag and what tells clients that it changed. */
export const avatarVersion = (png: Buffer): string => crypto.createHash("sha256").update(png).digest("hex").slice(0, 16);

/** The avatar files in the data dir. Paths come from the crew id alone, never from the stored file name. */
export class CrewAvatars {
  constructor(private readonly dir: string) {}

  static fileName(crewId: string): string {
    if (!CREW_ID.test(crewId)) throw new ValidationError("Invalid crew id");
    return `${crewId}.png`;
  }

  read(crewId: string): Promise<Buffer | null> {
    return readRegularBytes(path.join(this.dir, CrewAvatars.fileName(crewId)), MAX_AVATAR_BYTES).then((read) => read?.bytes ?? null);
  }

  async write(crewId: string, png: Buffer): Promise<void> {
    const file = path.join(this.dir, CrewAvatars.fileName(crewId));
    await fs.mkdir(this.dir, { recursive: true });
    await writeFileAtomic(file, png, { mode: 0o600 });
  }

  async remove(crewId: string): Promise<void> {
    await fs.rm(path.join(this.dir, CrewAvatars.fileName(crewId)), { force: true });
  }
}
