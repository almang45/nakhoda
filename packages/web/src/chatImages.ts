import { CHAT_IMAGE_TYPES, MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGE_SIDE } from "@nakhoda/shared";
import { dataUrl } from "./api";

/** An image in the message box. It is uploaded when the message is sent. */
export interface Attachment {
  key: string;
  name: string;
  image: Blob;
  /** data: URL, as the daemon's CSP allows no blob: images. */
  url: string;
}

// Not crypto.randomUUID: a page served over plain http on another address has none.
let lastKey = 0;

/** The images of a paste. Office programs add a picture of the copied text, which stays a text paste. */
export function pastedImages(data: DataTransfer): File[] {
  if (data.getData("text/plain") && data.getData("text/html")) return [];
  return [...data.files].filter((f) => f.type.startsWith("image/"));
}

function encode(bitmap: ImageBitmap, type: "image/png" | "image/jpeg"): Promise<Blob> {
  const scale = Math.min(1, MAX_CHAT_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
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
      image = await encode(bitmap, "image/png");
      if (image.size > MAX_CHAT_IMAGE_BYTES) image = await encode(bitmap, "image/jpeg");
    }
  } finally {
    bitmap.close();
  }
  if (image.size > MAX_CHAT_IMAGE_BYTES) throw new Error(`${file.name} is over ${MAX_CHAT_IMAGE_BYTES / 1_000_000} MB`);
  return { key: String(++lastKey), name: file.name, image, url: await dataUrl(image) };
}
