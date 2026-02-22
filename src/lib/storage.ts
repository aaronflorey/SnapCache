import { MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, MULTIPART_PART_SIZE } from "./constants";
import { HttpError } from "./errors";
import { concatBytes } from "./multipart";
import type { Bytes } from "../types";

export function getLimitForMime(contentType: string): { kind: "image" | "video"; limit: number } {
  const mime = contentType.toLowerCase();

  if (mime === "image/svg+xml") {
    throw new HttpError(415, "image/svg+xml is not allowed");
  }

  if (mime.startsWith("image/")) return { kind: "image", limit: MAX_IMAGE_BYTES };
  if (mime.startsWith("video/")) return { kind: "video", limit: MAX_VIDEO_BYTES };

  throw new HttpError(415, "Only image/* and video/* uploads are supported");
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function generateUniqueId(bucket: R2Bucket): Promise<string> {
  for (let i = 0; i < 5; i += 1) {
    const id = toHex(crypto.getRandomValues(new Uint8Array(16)));
    if (!(await bucket.head(id))) return id;
  }

  throw new HttpError(500, "Failed to generate a unique id");
}

export async function putMultipartFromStream(
  bucket: R2Bucket,
  key: string,
  stream: ReadableStream<Bytes>,
  options: R2MultipartOptions,
): Promise<number> {
  const upload = await bucket.createMultipartUpload(key, options);
  const reader = stream.getReader();
  const parts: R2UploadedPart[] = [];
  let pending: Bytes = new Uint8Array(0);
  let partNumber = 1;
  let uploaded = 0;

  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;

      pending = concatBytes(pending, next.value);
      while (pending.length >= MULTIPART_PART_SIZE) {
        const part = pending.slice(0, MULTIPART_PART_SIZE);
        pending = pending.slice(MULTIPART_PART_SIZE);
        parts.push(await upload.uploadPart(partNumber, part));
        uploaded += part.length;
        partNumber += 1;
      }
    }

    if (pending.length === 0 && parts.length === 0) {
      throw new HttpError(400, "File is empty");
    }

    if (pending.length > 0) {
      parts.push(await upload.uploadPart(partNumber, pending));
      uploaded += pending.length;
    }

    await upload.complete(parts);
    return uploaded;
  } catch (error) {
    await upload.abort().catch(() => undefined);
    throw error;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
