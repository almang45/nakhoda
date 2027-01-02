import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import { errorCode, errorMessage, logEvent } from "./log.js";

interface BoundedBytes {
  bytes: Buffer;
  /** Size on disk, which may exceed the bytes actually read. */
  size: number;
  mtimeMs: number;
  /** Permission bits. */
  mode: number;
}
export interface BoundedRead extends Omit<BoundedBytes, "bytes"> {
  text: string;
}

/**
 * Reads at most maxBytes from the start (or the end) of a regular file through one handle, so the type/size check and the read
 * cannot race a swap of the path. O_NOFOLLOW refuses symlinks; O_NONBLOCK keeps a FIFO from hanging
 * the open. Returns null when the path is missing or not a regular file.
 */
export async function readRegularBytes(file: string, maxBytes: number, from: "start" | "end" = "start"): Promise<BoundedBytes | null> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (err) {
    const code = errorCode(err);
    // ELOOP: the path is a symlink, which these data directories never legitimately contain.
    if (code === "ENOENT" || code === "ELOOP") return null;
    throw err;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const length = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, from === "end" ? stat.size - length : 0);
    return { bytes: buf.subarray(0, bytesRead), size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

/** readRegularBytes as UTF-8 text. */
export async function readRegularFile(file: string, maxBytes: number, from: "start" | "end" = "start"): Promise<BoundedRead | null> {
  const read = await readRegularBytes(file, maxBytes, from);
  if (!read) return null;
  const { bytes, ...rest } = read;
  return { text: bytes.toString("utf8"), ...rest };
}

/**
 * Writes via a temp file and rename so readers never see a partial file. The temp name is unique per
 * call: concurrent writers to the same path would otherwise rename each other's temp file away.
 */
export async function writeFileAtomic(file: string, content: string | Uint8Array, opts: { mode?: number; beforeRename?: () => Promise<void> } = {}): Promise<void> {
  const tmp = `${file}.tmp.${process.pid}.${crypto.randomUUID()}`;
  try {
    // "wx": a leftover or planted file at the temp path is never followed or truncated.
    await fs.writeFile(tmp, content, { encoding: "utf8", mode: opts.mode ?? 0o666, flag: "wx" });
    // A last check by the caller: throwing keeps the old file.
    await opts.beforeRename?.();
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch((cleanupErr: unknown) => {
      logEvent("warn", "safe-fs", "atomic_write_tmp_cleanup_failed", { file, error: errorMessage(cleanupErr) });
    });
    throw err;
  }
}

export const MAX_PATH_LENGTH = 4096;

/** A non-empty path string a request may carry: bounded, without NUL. */
export function isPathString(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= MAX_PATH_LENGTH && !value.includes("\0");
}
