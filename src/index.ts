export interface Env {
  MEDIA_BUCKET: R2Bucket;
  UPLOAD_API_KEY: string;
}

type Bytes = Uint8Array<ArrayBufferLike>;

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MULTIPART_PART_SIZE = 8 * 1024 * 1024;
const EDGE_TTL_SECONDS = 7 * 24 * 60 * 60;
const EDGE_CACHE_CONTROL = `public, max-age=${EDGE_TTL_SECONDS}, immutable`;
const EDGE_CDN_CACHE_CONTROL = `public, max-age=${EDGE_TTL_SECONDS}, s-maxage=${EDGE_TTL_SECONDS}, immutable`;

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function describeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
      cause: error.cause,
    };
  }

  if (typeof error === "string") {
    return { message: error };
  }

  return { value: error };
}

function json(data: unknown, init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { ...init, headers });
}

function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);

  const length = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;

  for (let i = 0; i < length; i += 1) {
    const aVal = i < aBytes.length ? aBytes[i] : 0;
    const bVal = i < bBytes.length ? bBytes[i] : 0;
    diff |= aVal ^ bVal;
  }

  return diff === 0;
}

function parseBoundary(contentType: string | null): string {
  if (!contentType) {
    throw new HttpError(400, "Missing Content-Type header");
  }

  const ct = contentType.toLowerCase();
  if (!ct.startsWith("multipart/form-data")) {
    throw new HttpError(400, "Content-Type must be multipart/form-data");
  }

  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = (match?.[1] ?? match?.[2] ?? "").trim();

  if (!boundary) {
    throw new HttpError(400, "Missing multipart boundary");
  }

  return boundary;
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
  if (a.length === 0) {
    return b;
  }
  if (b.length === 0) {
    return a;
  }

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

interface ParsedUpload {
  contentType: string;
  stream: ReadableStream<Bytes>;
  getSize: () => number;
}

function parseContentDisposition(value: string): { name?: string; filename?: string } {
  const out: { name?: string; filename?: string } = {};
  const parts = value.split(";").map((part) => part.trim());

  for (const part of parts) {
    const nameMatch = /^name="([^"]+)"$/i.exec(part);
    if (nameMatch) {
      out.name = nameMatch[1];
      continue;
    }

    const filenameMatch = /^filename="([^"]*)"$/i.exec(part);
    if (filenameMatch) {
      out.filename = filenameMatch[1];
    }
  }

  return out;
}

async function parseSingleFileMultipart(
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
    if (sep <= 0) {
      continue;
    }

    const key = line.slice(0, sep).trim().toLowerCase();
    const value = line.slice(sep + 1).trim();

    if (key === "content-disposition") {
      disposition = value;
    } else if (key === "content-type") {
      fileContentType = value;
    }
  }

  if (!disposition) {
    throw new HttpError(400, "Missing multipart content-disposition");
  }

  const parsedDisposition = parseContentDisposition(disposition);
  if (parsedDisposition.name !== "file") {
    throw new HttpError(400, "Expected multipart field named file");
  }

  if (!fileContentType) {
    throw new HttpError(415, "Missing file content-type");
  }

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
            if (seen > limitBytes) {
              throw new HttpError(413, "File exceeds size limit");
            }
            controller.enqueue(payload);
          }

          const suffixStart = boundaryIndex + boundaryBytes.length;
          const needed = suffixStart + 2;

          while (buffer.length < needed) {
            const readMore = await reader.read();
            if (readMore.done) {
              throw new HttpError(400, "Malformed multipart closing boundary");
            }
            buffer = concatBytes(buffer, readMore.value);
          }

          const a = buffer[suffixStart];
          const b = buffer[suffixStart + 1];

          if (a === 45 && b === 45) {
            done = true;
            controller.close();
            return;
          }

          if (a === 13 && b === 10) {
            throw new HttpError(400, "Only one multipart field is supported");
          }

          throw new HttpError(400, "Malformed multipart boundary terminator");
        }

        const keep = boundaryBytes.length + 4;
        if (buffer.length > keep) {
          const emit = buffer.slice(0, buffer.length - keep);
          seen += emit.length;
          if (seen > limitBytes) {
            throw new HttpError(413, "File exceeds size limit");
          }

          controller.enqueue(emit);
          buffer = buffer.slice(buffer.length - keep);
          return;
        }

        const next = await reader.read();
        if (next.done) {
          throw new HttpError(400, "Unexpected end of multipart payload");
        }

        buffer = concatBytes(buffer, next.value);
      }
    },
    cancel() {
      done = true;
      void reader.cancel();
    },
  });

  return {
    contentType: fileContentType,
    stream,
    getSize: () => seen,
  };
}

function getLimitForMime(contentType: string): { kind: "image" | "video"; limit: number } {
  const mime = contentType.toLowerCase();

  if (mime === "image/svg+xml") {
    throw new HttpError(415, "image/svg+xml is not allowed");
  }

  if (mime.startsWith("image/")) {
    return { kind: "image", limit: MAX_IMAGE_BYTES };
  }

  if (mime.startsWith("video/")) {
    return { kind: "video", limit: MAX_VIDEO_BYTES };
  }

  throw new HttpError(415, "Only image/* and video/* uploads are supported");
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function generateUniqueId(bucket: R2Bucket): Promise<string> {
  for (let i = 0; i < 5; i += 1) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const id = toHex(bytes);
    const existing = await bucket.head(id);
    if (!existing) {
      return id;
    }
  }

  throw new HttpError(500, "Failed to generate a unique id");
}

async function putMultipartFromStream(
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
      if (next.done) {
        break;
      }

      pending = concatBytes(pending, next.value);

      while (pending.length >= MULTIPART_PART_SIZE) {
        const part = pending.slice(0, MULTIPART_PART_SIZE);
        pending = pending.slice(MULTIPART_PART_SIZE);
        const uploadedPart = await upload.uploadPart(partNumber, part);
        parts.push(uploadedPart);
        uploaded += part.length;
        partNumber += 1;
      }
    }

    if (pending.length === 0 && parts.length === 0) {
      throw new HttpError(400, "File is empty");
    }

    if (pending.length > 0) {
      const uploadedPart = await upload.uploadPart(partNumber, pending);
      parts.push(uploadedPart);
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

function ensureUploadAuthorized(request: Request, env: Env): void {
  const supplied = request.headers.get("X-Api-Key") ?? "";
  const expected = env.UPLOAD_API_KEY ?? "";

  if (!expected) {
    throw new HttpError(500, "Upload API key is not configured");
  }

  if (!supplied || !safeEqual(supplied, expected)) {
    throw new HttpError(401, "Unauthorized");
  }
}

async function handleUpload(request: Request, env: Env): Promise<Response> {
  ensureUploadAuthorized(request, env);

  const boundary = parseBoundary(request.headers.get("content-type"));

  // Parse with the upper bound for video first.
  const parsed = await parseSingleFileMultipart(request, boundary, MAX_VIDEO_BYTES);
  const rule = getLimitForMime(parsed.contentType);

  if (rule.limit !== MAX_VIDEO_BYTES) {
    let seen = 0;
    const source = parsed.stream.getReader();
    const limited = new ReadableStream<Bytes>({
      async pull(controller) {
        const next = await source.read();
        if (next.done) {
          controller.close();
          return;
        }

        seen += next.value.length;
        if (seen > rule.limit) {
          throw new HttpError(413, "File exceeds size limit");
        }

        controller.enqueue(next.value);
      },
      cancel() {
        void source.cancel();
      },
    });

    const id = await generateUniqueId(env.MEDIA_BUCKET);
    const size = await putMultipartFromStream(env.MEDIA_BUCKET, id, limited, {
      httpMetadata: {
        contentType: parsed.contentType,
        cacheControl: EDGE_CDN_CACHE_CONTROL,
      },
      customMetadata: {
        uploadedAt: new Date().toISOString(),
        kind: rule.kind,
      },
    });

    const url = new URL(`/i/${id}`, request.url).toString();
    return json(
      {
        id,
        url,
        contentType: parsed.contentType,
        size,
      },
      { status: 200 },
    );
  }

  const id = await generateUniqueId(env.MEDIA_BUCKET);
  const size = await putMultipartFromStream(env.MEDIA_BUCKET, id, parsed.stream, {
    httpMetadata: {
      contentType: parsed.contentType,
      cacheControl: EDGE_CDN_CACHE_CONTROL,
    },
    customMetadata: {
      uploadedAt: new Date().toISOString(),
      kind: rule.kind,
    },
  });

  const url = new URL(`/i/${id}`, request.url).toString();
  return json(
    {
      id,
      url,
      contentType: parsed.contentType,
      size,
    },
    { status: 200 },
  );
}

function notFound(): Response {
  return json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
}

async function handleGetMedia(request: Request, env: Env, id: string): Promise<Response> {
  const cache = (caches as unknown as { default: Cache }).default;
  const cacheKey = new Request(request.url, request);

  const hit = await cache.match(cacheKey);
  if (hit) {
    return hit;
  }

  const object = await env.MEDIA_BUCKET.get(id);
  if (!object || !object.body) {
    return notFound();
  }

  const headers = new Headers();
  headers.set("Cache-Control", EDGE_CACHE_CONTROL);
  headers.set("CDN-Cache-Control", EDGE_CDN_CACHE_CONTROL);
  headers.set("Cloudflare-CDN-Cache-Control", EDGE_CDN_CACHE_CONTROL);
  headers.set("Content-Type", object.httpMetadata?.contentType ?? "application/octet-stream");
  headers.set("Content-Length", object.size.toString());
  if (object.httpEtag) {
    headers.set("ETag", object.httpEtag);
  }

  const response = new Response(object.body, { status: 200, headers });
  await cache.put(cacheKey, response.clone());
  return response;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      if (!env.MEDIA_BUCKET) {
        throw new HttpError(500, "MEDIA_BUCKET binding is not configured");
      }

      const url = new URL(request.url);

      if (request.method === "GET" && url.pathname === "/healthz") {
        return json({ ok: true });
      }

      if (request.method === "POST" && url.pathname === "/upload") {
        return await handleUpload(request, env);
      }

      if (request.method === "GET" && url.pathname.startsWith("/i/")) {
        const id = url.pathname.slice(3);
        if (!id) {
          return notFound();
        }
        return await handleGetMedia(request, env, id);
      }

      return notFound();
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status >= 500) {
          console.error("Request failed with HttpError", {
            method: request.method,
            url: request.url,
            status: error.status,
            message: error.message,
          });
        }
        return json({ error: error.message }, { status: error.status });
      }

      console.error("Unhandled request error", {
        method: request.method,
        url: request.url,
        error: describeError(error),
      });
      return json({ error: "Internal Server Error" }, { status: 500 });
    }
  },
};
