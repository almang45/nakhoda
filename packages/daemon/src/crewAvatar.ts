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
const ENCODE_TIMEOUT_MS = 20_000;
const CREW_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

interface Size {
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

function webpSize(bytes: Buffer): Size | null {
  switch (bytes.toString("latin1", 12, 16)) {
    case "VP8 ":
      return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    case "VP8L": {
      const bits = bytes.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    case "VP8X":
      return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
    default:
      return null;
  }
}

/** Size from the header of a PNG, JPEG or WebP, told apart by their bytes; null for anything else. */
export function imageSize(bytes: Buffer): Size | null {
  if (bytes.length < 30) return null;
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE) && bytes.toString("latin1", 12, 16) === "IHDR") {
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
const ENCODER = `
const { readFileSync } = require("node:fs");
const { parentPort, workerData } = require("node:worker_threads");
const { dir, glue, bytes, width, height, side } = workerData;
import(glue).then((photon) => {
  photon.initSync({ module: readFileSync(dir + "/photon_rs_bg.wasm") });
  let png = null;
  try {
    let image = photon.PhotonImage.new_from_byteslice(bytes);
    if (image.get_width() === width && image.get_height() === height) {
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
 * Checks an uploaded picture and re-encodes it as a 128x128 PNG. In a worker: a large picture takes up to half a
 * second and 260 MB, which ends with the worker instead of blocking the daemon and staying in its memory.
 */
export async function encodeAvatar(bytes: Buffer): Promise<Buffer> {
  if (bytes.length > MAX_AVATAR_BYTES) throw new ValidationError("The picture must be at most 4 MiB");
  const size = imageSize(bytes);
  if (!size) throw new ValidationError("The picture must be a PNG, JPEG or WebP image");
  const { width, height } = size;
  if (width < 1 || height < 1 || width > MAX_AVATAR_SIDE || height > MAX_AVATAR_SIDE) {
    throw new ValidationError(`The picture must be at most ${MAX_AVATAR_SIDE}x${MAX_AVATAR_SIDE} pixels`);
  }
  const dir = codecDir();
  const glue = pathToFileURL(path.join(dir, "photon_rs.js")).href;
  const worker = new Worker(ENCODER, { eval: true, workerData: { dir, glue, bytes, width, height, side: AVATAR_SIDE } });
  let timer: NodeJS.Timeout | undefined;
  try {
    const png = await new Promise<Uint8Array | null>((resolve, reject) => {
      timer = setTimeout(() => reject(new ValidationError("The picture took too long to decode")), ENCODE_TIMEOUT_MS);
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`Image worker exited with code ${code}`)));
    });
    if (!png) throw new ValidationError("The picture is damaged and could not be read");
    return Buffer.from(png);
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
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
