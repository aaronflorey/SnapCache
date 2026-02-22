import { HttpError } from "./errors";
import type { Bytes } from "../types";

export interface ParsedUpload {
  contentType: string;
  stream: ReadableStream<Bytes>;
}

function indexOfSubarray(haystack: Uint8Array, needle: Uint8Array): number {
  if (needle.length === 0 || haystack.length < needle.length) {
    return -1;
  }

  outer: for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        continue outer;
      }
    }
    return i;
  }

  return -1;
}

function concatBytes(a: Bytes, b: Bytes): Bytes {
  if (a.length === 0) return b;
  if (b.length === 0) return a;

  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Bytes>,
  marker: Bytes,
  maxBytes: number,
): Promise<{ before: Bytes; remainder: Bytes }> {
  let buffer: Bytes = new Uint8Array(0);

  while (true) {
    const markerIndex = indexOfSubarray(buffer, marker);
    if (markerIndex >= 0) {
      return {
        before: buffer.slice(0, markerIndex),
        remainder: buffer.slice(markerIndex + marker.length),
      };
    }

    if (buffer.length > maxBytes) {
      throw new HttpError(400, "Multipart headers too large");
    }

    const next = await reader.read();
    if (next.done) {
      throw new HttpError(400, "Malformed multipart body");
    }

    buffer = concatBytes(buffer, next.value);
  }
}

function parseContentDisposition(value: string): { name?: string } {
  const out: { name?: string } = {};

  for (const part of value.split(";").map((part) => part.trim())) {
    const nameMatch = /^name="([^"]+)"$/i.exec(part);
    if (nameMatch) {
      out.name = nameMatch[1];
    }
  }

  return out;
}

export async function parseSingleFileMultipart(
  request: Request,
  boundary: string,
  limitBytes: number,
): Promise<ParsedUpload> {
  if (!request.body) {
    throw new HttpError(400, "Request body is required");
  }

  const reader = request.body.getReader();
  const encoder = new TextEncoder();
  const headerSeparator = encoder.encode("\r\n\r\n");
  const boundaryLine = `--${boundary}\r\n`;
  const boundaryBytes = encoder.encode(`\r\n--${boundary}`);

  const { before: rawHeaderBlock, remainder } = await readUntil(reader, headerSeparator, 64 * 1024);
  const headerText = new TextDecoder().decode(rawHeaderBlock);

  if (!headerText.startsWith(boundaryLine)) {
    throw new HttpError(400, "Malformed multipart body");
  }

  const headerLines = headerText
    .slice(boundaryLine.length)
    .split("\r\n")
    .map((line) => line.trim())
    .filter(Boolean);

  let disposition: string | undefined;
  let fileContentType: string | undefined;

  for (const line of headerLines) {
    const sep = line.indexOf(":");
    if (sep <= 0) continue;

    const key = line.slice(0, sep).trim().toLowerCase();
    const value = line.slice(sep + 1).trim();

    if (key === "content-disposition") disposition = value;
    if (key === "content-type") fileContentType = value;
  }

  if (!disposition) throw new HttpError(400, "Missing multipart content-disposition");
  if (parseContentDisposition(disposition).name !== "file") {
    throw new HttpError(400, "Expected multipart field named file");
  }
  if (!fileContentType) throw new HttpError(415, "Missing file content-type");

  let seen = 0;
  let buffer: Bytes = remainder;
  let done = false;

  const stream = new ReadableStream<Bytes>({
    async pull(controller) {
      if (done) {
        controller.close();
        return;
      }

      while (true) {
        const boundaryIndex = indexOfSubarray(buffer, boundaryBytes);
        if (boundaryIndex >= 0) {
          const payload = buffer.slice(0, boundaryIndex);
          if (payload.length > 0) {
            seen += payload.length;
            if (seen > limitBytes) throw new HttpError(413, "File exceeds size limit");
            controller.enqueue(payload);
          }

          const suffixStart = boundaryIndex + boundaryBytes.length;
          while (buffer.length < suffixStart + 2) {
            const readMore = await reader.read();
            if (readMore.done) throw new HttpError(400, "Malformed multipart closing boundary");
            buffer = concatBytes(buffer, readMore.value);
          }

          const a = buffer[suffixStart];
          const b = buffer[suffixStart + 1];
          if (a === 45 && b === 45) {
            done = true;
            controller.close();
            return;
          }
          if (a === 13 && b === 10) throw new HttpError(400, "Only one multipart field is supported");
          throw new HttpError(400, "Malformed multipart boundary terminator");
        }

        const keep = boundaryBytes.length + 4;
        if (buffer.length > keep) {
          const emit = buffer.slice(0, buffer.length - keep);
          seen += emit.length;
          if (seen > limitBytes) throw new HttpError(413, "File exceeds size limit");
          controller.enqueue(emit);
          buffer = buffer.slice(buffer.length - keep);
          return;
        }

        const next = await reader.read();
        if (next.done) throw new HttpError(400, "Unexpected end of multipart payload");
        buffer = concatBytes(buffer, next.value);
      }
    },
    cancel() {
      done = true;
      void reader.cancel();
    },
  });

  return { contentType: fileContentType, stream };
}

export { concatBytes };
