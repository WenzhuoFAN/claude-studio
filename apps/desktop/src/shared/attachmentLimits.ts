export const MAX_IMAGE = 20 * 1024 * 1024;
export const MAX_FILE = 50 * 1024 * 1024;
export const MAX_COUNT = 20;

/** Image types Claude accepts as image content. */
export const IMAGE_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
export const BLOB_CHUNK = 512 * 1024;
export function attachmentLimit(name: string, mime = "") {
  const dot = name.lastIndexOf(".");
  const image = dot > 0 ? IMAGE_MIME[name.slice(dot).toLowerCase()] : Object.values(IMAGE_MIME).includes(mime);
  return image ? MAX_IMAGE : MAX_FILE;
}
