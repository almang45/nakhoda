import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGE_SIDE } from "@nakhoda/shared";
import { imageSize } from "./crewAvatar.js";
import { errorCode, errorMessage, logEvent } from "./log.js";
import { ValidationError } from "./runtime/engines.js";
import { readRegularBytes, writeFileAtomic } from "./safeFs.js";

/** An upload that no message names after this long was never sent. */
export const UNSENT_IMAGE_MS = 60 * 60 * 1000;
export const CHAT_IMAGE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const CHAT_IMAGE_TOO_LARGE = `An image must be at most ${MAX_CHAT_IMAGE_BYTES / 1_000_000} MB`;

export interface ChatImage {
  id: string;
  mediaType: string;
  bytes: Buffer;
}

interface ImageInfo {
  mediaType: string;
  width: number;
  height: number;
}

/** Type and size from the bytes alone; null for anything but PNG, JPEG, WebP and GIF. */
export function imageInfo(bytes: Buffer): ImageInfo | null {
  if (bytes.length < 30) return null;
  const head = bytes.toString("latin1", 0, 16);
  if (/^GIF8[79]a/.test(head)) return { mediaType: "image/gif", width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  // The extended header holds the canvas size, also of an animation, which imageSize refuses.
  if (/^RIFF.{4}WEBPVP8X/s.test(head)) return { mediaType: "image/webp", width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
  const size = imageSize(bytes);
  if (!size) return null;
  const mediaType = bytes[0] === 0x89 ? "image/png" : bytes[0] === 0xff ? "image/jpeg" : "image/webp";
  return { mediaType, ...size };
}

/** The images of all chats in the data dir, by a generated id. State and transcripts hold only the ids. */
export class ChatImages {
  constructor(private readonly dir: string) {}

  async save(bytes: Buffer): Promise<string> {
    if (bytes.length > MAX_CHAT_IMAGE_BYTES) throw new ValidationError(CHAT_IMAGE_TOO_LARGE);
    const info = imageInfo(bytes);
    if (!info) throw new ValidationError("The file is not a PNG, JPEG, WebP or GIF image");
    if (Math.min(info.width, info.height) < 1 || Math.max(info.width, info.height) > MAX_CHAT_IMAGE_SIDE) {
      throw new ValidationError(`An image must be at most ${MAX_CHAT_IMAGE_SIDE}x${MAX_CHAT_IMAGE_SIDE} pixels`);
    }
    const id = crypto.randomUUID();
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(path.join(this.dir, id), bytes, { mode: 0o600 });
    return id;
  }

  /** Null for an id that is none of ours, and for an image that is gone. */
  async read(id: string): Promise<ChatImage | null> {
    if (!CHAT_IMAGE_ID.test(id)) return null;
    const bytes = (await readRegularBytes(path.join(this.dir, id), MAX_CHAT_IMAGE_BYTES))?.bytes;
    const info = bytes && imageInfo(bytes);
    return info ? { id, mediaType: info.mediaType, bytes } : null;
  }

  /** An old mtime ends the time an unsent upload gets, so the image goes as soon as its chat does. */
  async markSent(images: ChatImage[]): Promise<void> {
    try {
      await Promise.all(images.map(({ id }) => fs.utimes(path.join(this.dir, id), 0, 0)));
    } catch (err) {
      logEvent("warn", "chat-images", "mark_sent_failed", { error: errorMessage(err) });
    }
  }

  /** Returns how many it deleted. Files not changed since `keepUntil` stay: they may belong to a damaged state that was moved aside. */
  async prune(keep: (id: string) => boolean, keepUntil: number): Promise<number> {
    const entries = await fs.readdir(this.dir).catch((err: unknown) => {
      if (errorCode(err) === "ENOENT") return [];
      throw err;
    });
    let removed = 0;
    for (const entry of entries) {
      const file = path.join(this.dir, entry);
      const stat = await fs.stat(file).catch((err: unknown) => {
        // Deleted by another prune, or a temp file renamed meanwhile.
        if (errorCode(err) === "ENOENT") return null;
        throw err;
      });
      // ctime, because markSent sets the mtime.
      if (!stat || Date.now() - stat.mtimeMs < UNSENT_IMAGE_MS || stat.ctimeMs <= keepUntil || keep(entry)) continue;
      await fs.rm(file, { force: true });
      removed++;
    }
    return removed;
  }
}
