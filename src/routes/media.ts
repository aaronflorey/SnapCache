import type { Env } from "../types";
import { EDGE_CACHE_CONTROL, EDGE_CDN_CACHE_CONTROL } from "../lib/constants";
import { notFound } from "../lib/http";

export async function handleGetMedia(request: Request, env: Env, id: string): Promise<Response> {
  const cache = (caches as unknown as { default: Cache }).default;
  const cacheKey = new Request(request.url, request);

  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const object = await env.MEDIA_BUCKET.get(id);
  if (!object || !object.body) return notFound();

  const headers = new Headers();
  headers.set("Cache-Control", EDGE_CACHE_CONTROL);
  headers.set("CDN-Cache-Control", EDGE_CDN_CACHE_CONTROL);
  headers.set("Cloudflare-CDN-Cache-Control", EDGE_CDN_CACHE_CONTROL);
  headers.set("Content-Type", object.httpMetadata?.contentType ?? "application/octet-stream");
  headers.set("Content-Length", object.size.toString());
  if (object.httpEtag) headers.set("ETag", object.httpEtag);

  const response = new Response(object.body, { status: 200, headers });
  await cache.put(cacheKey, response.clone());
  return response;
}
