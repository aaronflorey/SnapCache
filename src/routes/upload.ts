import type { Env, Bytes } from "../types";
import { EDGE_CDN_CACHE_CONTROL, MAX_VIDEO_BYTES } from "../lib/constants";
import { HttpError } from "../lib/errors";
import { json, parseBoundary } from "../lib/http";
import { parseSingleFileMultipart } from "../lib/multipart";
import { generateUniqueId, getLimitForMime, putMultipartFromStream } from "../lib/storage";
import { requireApiKey } from "../lib/auth";

export async function handleUpload(request: Request, env: Env): Promise<Response> {
  requireApiKey(request, env);

  const parsed = await parseSingleFileMultipart(request, parseBoundary(request.headers.get("content-type")), MAX_VIDEO_BYTES);
  const rule = getLimitForMime(parsed.contentType);

  const stream =
    rule.limit === MAX_VIDEO_BYTES
      ? parsed.stream
      : limitStreamByBytes(parsed.stream, rule.limit);

  const id = await generateUniqueId(env.MEDIA_BUCKET);
  const size = await putMultipartFromStream(env.MEDIA_BUCKET, id, stream, {
    httpMetadata: {
      contentType: parsed.contentType,
      cacheControl: EDGE_CDN_CACHE_CONTROL,
    },
    customMetadata: {
      uploadedAt: new Date().toISOString(),
      kind: rule.kind,
    },
  });

  return json(
    {
      id,
      url: new URL(`/i/${id}`, request.url).toString(),
      contentType: parsed.contentType,
      size,
    },
    { status: 200 },
  );
}

function limitStreamByBytes(stream: ReadableStream<Bytes>, limit: number): ReadableStream<Bytes> {
  let seen = 0;
  const source = stream.getReader();

  return new ReadableStream<Bytes>({
    async pull(controller) {
      const next = await source.read();
      if (next.done) {
        controller.close();
        return;
      }

      seen += next.value.length;
      if (seen > limit) {
        throw new HttpError(413, "File exceeds size limit");
      }

      controller.enqueue(next.value);
    },
    cancel() {
      void source.cancel();
    },
  });
}
