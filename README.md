# SnapCache Ephemeral Media Uploader

Cloudflare Worker service (built with Hono) for uploading authenticated images/videos to R2 and serving them via stable unguessable URLs.

- Upload endpoint: `POST /upload` (API key required)
- Public media endpoint: `GET /i/:id`
- Health endpoint: `GET /healthz`
- Admin console: `GET /admin` (password-only login using `UPLOAD_API_KEY`)
- Retention: objects expire after 7 days via R2 lifecycle
- Edge cache: Worker uses `caches.default` with a 7-day immutable cache header

## How It Works

- Uploads are stored in private R2 under random 128-bit hex IDs.
- URL format is stable: `/i/<id>`.
- Objects are deleted by R2 lifecycle after 7 days.
- Cached edge responses can continue to be served until TTL expiry, then requests return 404.

## Validation and Limits

- Allowed MIME types: `image/*` and `video/*`
- Rejected MIME type: `image/svg+xml`
- Image size limit: 10 MiB
- Video size limit: 100 MiB
- Upload parsing uses streaming multipart ingestion to avoid buffering full files in memory.

## Prerequisites

- Cloudflare account with Workers + R2 enabled
- Node.js LTS
- Bun
- Wrangler CLI (`bun add -g wrangler` or local dev dependency)

## One-Time Setup

1. Log in to Wrangler:

```bash
bunx wrangler login
```

2. Create the R2 bucket (example: `ui-snapshots`):

```bash
bunx wrangler r2 bucket create ui-snapshots
```

3. Apply lifecycle policy from `lifecycle.json` (included in this repo):

```bash
bunx wrangler r2 bucket lifecycle set ui-snapshots --file lifecycle.json
```

4. Verify lifecycle rules:

```bash
bunx wrangler r2 bucket lifecycle list ui-snapshots
```

5. Update `bucket_name` in `wrangler.toml` if your bucket name differs.
   If you're setting up from source, start by copying `wrangler.toml.example` to `wrangler.toml`.
6. Install dependencies:

```bash
bun install
```

7. Set upload secret:

```bash
wrangler secret put UPLOAD_API_KEY
```

8. Deploy:

```bash
bun run deploy
```

`lifecycle.json` uses the S3 `PutBucketLifecycleConfiguration` format and sets expiration to 7 days for all objects.

## Local Development

```bash
bun run dev
```

## API

### `POST /upload`

Headers:

- `X-Api-Key: <key>`
- `Content-Type: multipart/form-data`

Form fields:

- `file` (required)

Success response:

```json
{
  "id": "a1b2c3d4...",
  "url": "https://<your-domain>/i/<id>",
  "contentType": "image/png",
  "size": 123456
}
```

Error status codes:

- `400` malformed request or missing file
- `401` invalid/missing API key
- `413` over size limit
- `415` unsupported media type
- `500` unexpected error

### `GET /i/:id`

- Public endpoint, no auth.
- Returns media bytes if object exists.
- Response headers include:
- `Content-Type`
- `Cache-Control: public, max-age=604800, immutable`
- `ETag` (when available)
- Returns `404` if object is missing/deleted.

### `GET /healthz`

```json
{ "ok": true }
```

### Admin Console

- `GET /admin` shows login form and, after authentication, lists uploaded images.
- `POST /admin/login` signs in using the upload API key as the password (no username).
- `POST /admin/delete` deletes a listed image from R2.
- Pagination is cursor-based via `cursor` + `limit` query params.


## Usage Example

Upload:

```bash
curl -sS \
  -H "X-Api-Key: $UPLOAD_API_KEY" \
  -F "file=@screenshot.png" \
  https://img.example.com/upload
```

Embed in GitHub markdown:

```md
![UI change](https://img.example.com/i/<id>)
```

## Optional Custom Domain

Configure route in dashboard or `wrangler.toml`:

- `img.example.com/*` -> this Worker

## Caching Notes

- Worker explicitly checks and populates `caches.default` for `/i/*`.
- Media responses include `Cache-Control`, `CDN-Cache-Control`, and `Cloudflare-CDN-Cache-Control` for a 7-day immutable TTL.
- Uploaded R2 objects store `cacheControl` metadata so the same caching policy is preserved if served from an R2 custom domain.
- 404 responses are served with `Cache-Control: no-store` and are not inserted into edge cache.
