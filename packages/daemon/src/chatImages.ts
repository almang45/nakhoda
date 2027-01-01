import crypto from "node:crypto";
import { existsSync, renameSync, rmSync, utimesSync, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGE_SIDE } from "@nakhoda/shared";
import { imageSize, isReadable, webpSize, type Size } from "./crewAvatar.js";
import { serialized } from "./git/repoLock.js";
import { errorCode, errorMessage, logEvent } from "./log.js";
import { ValidationError } from "./runtime/engines.js";
import { readRegularBytes, writeFileAtomic } from "./safeFs.js";

/** An upload that was not sent after this long is deleted by the next sweep, which runs as often. */
export const UNSENT_IMAGE_MS = 60 * 60 * 1000;
/** How long an image stays once no chat is found to name it: a start with a lost or damaged state names none. */
export const UNUSED_IMAGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_UNSENT_BYTES = 100_000_000;
export const CHAT_IMAGE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const CHAT_IMAGE_TOO_LARGE = `An image must be at most ${MAX_CHAT_IMAGE_BYTES / 1_000_000} MB`;

export interface ChatImage {
  id: string;
  mediaType: string;
  bytes: Buffer;
}

interface ImageInfo extends Size {
  mediaType: string;
}

/** A message names an image that is not there; the client can upload it again. */
export class ImageGoneError extends ValidationError {}

/** Too many uploads wait to be sent. */
export class UnsentImagesError extends Error {}

/** Set until a message with the image is recorded. */
const UNSENT = ".unsent";

/** Screen size of a GIF. As with WebP below, no frame may be larger: 154 bytes took 600 MB. */
function gifSize(bytes: Buffer): Size | null {
  const screen = { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  const colours = (flags: number): number => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  let frames = 0;
  let at = 13 + colours(bytes[10]);
  for (;;) {
    if (bytes[at] === 0x2c && at + 10 <= bytes.length) {
      if (bytes.readUInt16LE(at + 5) > screen.width || bytes.readUInt16LE(at + 7) > screen.height) return null;
      frames++;
      at += 11 + colours(bytes[at + 9]);
    } else if (bytes[at] === 0x21) at += 2;
    // The end, or nothing a decoder goes on from.
    else return frames > 0 ? screen : null;
    while (bytes[at]) at += bytes[at] + 1;
    at++;
  }
}

/** Canvas size of an animated WebP. A frame is decoded at its own size, 90 bytes into 2 GB, so none may be larger than the canvas. */
function animatedWebpSize(bytes: Buffer): Size | null {
  const canvas = { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
  let frames = 0;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const length = bytes.readUInt32LE(at + 4);
    const type = bytes.toString("latin1", at, at + 4);
    if (type === "VP8 " || type === "VP8L") return null;
    if (type === "ANMF") {
      // Its position, size and duration come before the frame.
      const frame = webpSize(bytes.subarray(at + 8, at + 8 + length), 16);
      if (!frame || frame.width > canvas.width || frame.height > canvas.height) return null;
      frames++;
    }
    at += 8 + length + (length % 2);
  }
  return frames > 0 ? canvas : null;
}

/** Type and size from the bytes alone; null for anything but PNG, JPEG, WebP and GIF. */
export function imageInfo(bytes: Buffer): ImageInfo | null {
  if (bytes.length < 30) return null;
  const head = bytes.toString("latin1", 0, 16);
  if (/^GIF8[79]a/.test(head)) {
    const screen = gifSize(bytes);
    return screen && { mediaType: "image/gif", ...screen };
  }
  const isWebp = /^RIFF.{4}WEBP/s.test(head);
  // The codec fills in what is cut off.
  if (isWebp && bytes.readUInt32LE(4) + 8 > bytes.length) return null;
  const size = imageSize(bytes) ?? (isWebp && head.endsWith("VP8X") ? animatedWebpSize(bytes) : null);
  if (!size) return null;
  const mediaType = bytes[0] === 0x89 ? "image/png" : bytes[0] === 0xff ? "image/jpeg" : "image/webp";
  return { mediaType, ...size };
}

/** The images of all chats in the data dir, by a generated id. State and transcripts hold only the ids. */
export class ChatImages {
  /** The ids of each message being sent: from before its images are read until it is recorded or refused. */
  readonly sending = new Set<string[]>();
  private stopped = false;

  constructor(private readonly dir: string) {}

  /** From here on nothing is renamed or deleted; the next start does what is left. */
  stop(): void {
    this.stopped = true;
  }

  async save(bytes: Buffer): Promise<string> {
    if (bytes.length > MAX_CHAT_IMAGE_BYTES) throw new ValidationError(CHAT_IMAGE_TOO_LARGE);
    const info = imageInfo(bytes);
    if (!info) throw new ValidationError("The file is not a PNG, JPEG, WebP or GIF image");
    if (Math.min(info.width, info.height) < 1 || Math.max(info.width, info.height) > MAX_CHAT_IMAGE_SIDE) {
      throw new ValidationError(`An image must be at most ${MAX_CHAT_IMAGE_SIDE}x${MAX_CHAT_IMAGE_SIDE} pixels`);
    }
    // One at a time: each decode can take 200 MB, and the next upload must see this one in the total.
    return serialized(this.dir, async () => {
      if ((await this.unsentBytes()) + bytes.length > MAX_UNSENT_BYTES) {
        throw new UnsentImagesError("Too many uploaded images wait to be sent; each is deleted one to two hours after its upload, try again then");
      }
      if (!(await isReadable(bytes, info))) throw new ValidationError("The image is damaged, or of a kind that cannot be read");
      const id = crypto.randomUUID();
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      await writeFileAtomic(path.join(this.dir, id + UNSENT), bytes, { mode: 0o600 });
      return id;
    });
  }

  private async unsentBytes(): Promise<number> {
    let total = 0;
    for (const entry of await this.entries()) {
      if (!CHAT_IMAGE_ID.test(entry)) total += (await this.stat(entry))?.size ?? 0;
    }
    return total;
  }

  private entries(): Promise<string[]> {
    return fs.readdir(this.dir).catch((err: unknown) => {
      if (errorCode(err) === "ENOENT") return [];
      throw err;
    });
  }

  /** Null for a file that is gone meanwhile. */
  private stat(entry: string): Promise<Stats | null> {
    return fs.stat(path.join(this.dir, entry)).catch((err: unknown) => {
      if (errorCode(err) === "ENOENT") return null;
      throw err;
    });
  }

  /** Null for an id that is none of ours, and for an image that is gone. */
  async read(id: string): Promise<ChatImage | null> {
    if (!CHAT_IMAGE_ID.test(id)) return null;
    const file = path.join(this.dir, id);
    const read = async (name: string) => (await readRegularBytes(name, MAX_CHAT_IMAGE_BYTES))?.bytes;
    // The sent name twice: it may be renamed between the first two.
    const bytes = (await read(file)) ?? (await read(file + UNSENT)) ?? (await read(file));
    const info = bytes && imageInfo(bytes);
    return info ? { id, mediaType: info.mediaType, bytes } : null;
  }

  /** Once a message names them. */
  async markSent(ids: string[]): Promise<void> {
    try {
      await serialized(this.dir, () => {
        for (const id of ids) this.keepSent(id);
        return Promise.resolve();
      });
    } catch (err) {
      // The next prune does it.
      logEvent("warn", "chat-images", "mark_sent_failed", { error: errorMessage(err) });
    }
  }

  /** The mtime of a sent image is 0 while it is in use, and else when it was first found unused. */
  private keepSent(id: string): void {
    if (this.stopped) return;
    const file = path.join(this.dir, id);
    if (existsSync(file + UNSENT)) renameSync(file + UNSENT, file);
    utimesSync(file, 0, 0);
  }

  /** Returns how many it deleted. Those in `deleted` do not wait a week: their chat is known to be gone. */
  prune(inUse: (id: string) => boolean, deleted: string[] = []): Promise<number> {
    return serialized(this.dir, async () => {
      let removed = 0;
      for (const entry of await this.entries()) {
        const file = path.join(this.dir, entry);
        const stat = await this.stat(entry);
        if (this.stopped) break;
        if (!stat) continue;
        // No await from here on: a send or the stop could come between the check and the change.
        const sent = CHAT_IMAGE_ID.test(entry);
        const id = entry.replace(UNSENT, "");
        if (CHAT_IMAGE_ID.test(id) && inUse(id)) {
          if (!sent || stat.mtimeMs !== 0) this.keepSent(id);
        } else if ([...this.sending].some((ids) => ids.includes(id))) {
          continue;
        } else if (deleted.includes(id)) {
          rmSync(file, { force: true });
          removed++;
        } else if (sent && stat.mtimeMs === 0) {
          const now = new Date();
          utimesSync(file, now, now);
        } else if (Date.now() - stat.mtimeMs > (sent ? UNUSED_IMAGE_MS : UNSENT_IMAGE_MS)) {
          rmSync(file, { force: true });
          removed++;
        }
      }
      return removed;
    });
  }
}
