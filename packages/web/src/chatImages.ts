import { CHAT_IMAGE_TYPES, MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGE_SIDE } from "@nakhoda/shared";
import { api, dataUrl } from "./api";

/** An image in the message box. It is uploaded when the message is sent. */
export interface Attachment {
  key: string;
  name: string;
  image: Blob;
  /** data: URL, as the daemon's CSP allows no blob: images. */
  url: string;
  /** Set by an upload, so that a retry of a refused send can use it again. */
  uploaded?: { id: string; at: number };
}

/** Half as long as the daemon keeps an upload that is not sent. */
const REUSE_UPLOAD_MS = 30 * 60 * 1000;

/** Returns the id to send. */
export async function uploadImage(attachment: Attachment): Promise<string> {
  if (!attachment.uploaded || Date.now() - attachment.uploaded.at > REUSE_UPLOAD_MS) {
    attachment.uploaded = { id: await api.uploadChatImage(attachment.image), at: Date.now() };
  }
  return attachment.uploaded.id;
}

// Not crypto.randomUUID: a page served over plain http on another address has none.
let lastKey = 0;

/** The images of a paste. Office programs add a picture of the copied text, which stays a text paste. */
export function pastedImages(data: DataTransfer): File[] {
  if (data.getData("text/plain") && data.getData("text/html")) return [];
  return [...data.files].filter((f) => f.type.startsWith("image/"));
}

/** The plain text of a paste, without the names that a file manager adds for copied files. */
export function pastedText(data: DataTransfer): string {
  const text = data.getData("text/plain");
  const names = new Set([...data.files].map((f) => f.name));
  return text.split(/[\r\n]+/).every((line) => !line || names.has(line)) ? "" : text;
}

function encode(bitmap: ImageBitmap, type: "image/png" | "image/jpeg", side: number): Promise<Blob> {
  const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("The image could not be made smaller");
  if (type === "image/jpeg") {
    // JPEG has no transparency; without this it turns black.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The image could not be made smaller"))), type, 0.9));
}

/** Checks that the browser can read the image, and makes one over the limits smaller: a screenshot of a large screen is. */
export async function attachImage(file: File): Promise<Attachment> {
  if (!CHAT_IMAGE_TYPES.includes(file.type)) throw new Error(`${file.name} is not a PNG, JPEG, WebP or GIF image`);
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error(`${file.name} could not be read as an image`);
  });
  let image: Blob = file;
  try {
    if (Math.max(bitmap.width, bitmap.height) > MAX_CHAT_IMAGE_SIDE || file.size > MAX_CHAT_IMAGE_BYTES) {
      image = await encode(bitmap, "image/png", MAX_CHAT_IMAGE_SIDE);
      if (image.size > MAX_CHAT_IMAGE_BYTES) image = await encode(bitmap, "image/jpeg", MAX_CHAT_IMAGE_SIDE);
      if (image.size > MAX_CHAT_IMAGE_BYTES) image = await encode(bitmap, "image/jpeg", MAX_CHAT_IMAGE_SIDE / 2);
    }
  } finally {
    bitmap.close();
  }
  if (image.size > MAX_CHAT_IMAGE_BYTES) throw new Error(`${file.name} is over ${MAX_CHAT_IMAGE_BYTES / 1_000_000} MB`);
  return { key: String(++lastKey), name: file.name, image, url: await dataUrl(image) };
}
