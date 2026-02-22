import type { Hono } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { ADMIN_COOKIE_NAME, ADMIN_PAGE_SIZE } from "../lib/constants";
import { HttpError } from "../lib/errors";
import { escapeHtml, notFound, safeEqual } from "../lib/http";
import { requireAdmin } from "../lib/auth";
import type { Env } from "../types";

export function registerAdminRoutes(app: Hono<{ Bindings: Env }>): void {
  app.get("/admin", async (c) => {
    try {
      requireAdmin(c);
    } catch {
      return c.html(renderLoginPage(), 401);
    }

    const cursor = c.req.query("cursor") ?? "";
    const pageSize = normalizeLimit(c.req.query("limit"));
    const listing = await c.env.MEDIA_BUCKET.list({ cursor: cursor || undefined, limit: pageSize });
    const images = listing.objects.filter((obj) => obj.httpMetadata?.contentType?.toLowerCase().startsWith("image/"));

    return c.html(
      renderAdminPage({
        request: c.req.raw,
        objects: images,
        cursor,
        nextCursor: listing.truncated ? listing.cursor : "",
        pageSize,
      }),
    );
  });

  app.post("/admin/login", async (c) => {
    const password = String((await c.req.formData()).get("password") ?? "");
    const expected = c.env.UPLOAD_API_KEY ?? "";

    if (!expected) throw new HttpError(500, "Upload API key is not configured");
    if (!password || !safeEqual(password, expected)) {
      return c.html(renderLoginPage("Invalid password"), 401);
    }

    setCookie(c, ADMIN_COOKIE_NAME, expected, {
      path: "/admin",
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      maxAge: 60 * 60 * 8,
    });
    return c.redirect("/admin", 302);
  });

  app.get("/admin/logout", (c) => {
    deleteCookie(c, ADMIN_COOKIE_NAME, { path: "/admin" });
    return c.redirect("/admin", 302);
  });

  app.post("/admin/delete", async (c) => {
    requireAdmin(c);

    const form = await c.req.formData();
    const key = String(form.get("key") ?? "").trim();
    if (!key) throw new HttpError(400, "Missing object key");

    await c.env.MEDIA_BUCKET.delete(key);

    const cache = (caches as unknown as { default: Cache }).default;
    await cache.delete(new Request(new URL(`/i/${key}`, c.req.url).toString()));

    const redirectUrl = new URL("/admin", c.req.url);
    const cursor = String(form.get("cursor") ?? "");
    const limit = String(form.get("limit") ?? `${ADMIN_PAGE_SIZE}`);
    if (cursor) redirectUrl.searchParams.set("cursor", cursor);
    if (limit) redirectUrl.searchParams.set("limit", limit);

    return c.redirect(redirectUrl.toString(), 302);
  });

  app.all("/admin/*", () => notFound());
}

function normalizeLimit(limit: string | undefined): number {
  const parsed = Number.parseInt(limit ?? `${ADMIN_PAGE_SIZE}`, 10);
  return Number.isFinite(parsed) ? Math.min(100, Math.max(1, parsed)) : ADMIN_PAGE_SIZE;
}

function renderLoginPage(errorMessage?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>SnapCache Admin Login</title>
</head>
<body style="font-family:sans-serif;background:#111;color:#f5f5f5;min-height:100vh;display:grid;place-items:center">
  <form method="post" action="/admin/login" style="padding:20px;border:1px solid #333;background:#1b1b1b;min-width:320px">
    <h1 style="margin-top:0">Admin Login</h1>
    <p>Enter the upload API key as the admin password.</p>
    ${errorMessage ? `<p style="color:#ff8585">${escapeHtml(errorMessage)}</p>` : ""}
    <label>Password <input type="password" name="password" required autofocus style="width:100%" /></label>
    <button type="submit" style="margin-top:12px">Sign in</button>
  </form>
</body>
</html>`;
}

function renderAdminPage(opts: {
  request: Request;
  objects: R2Object[];
  cursor: string;
  nextCursor: string;
  pageSize: number;
}): string {
  const mediaRows = opts.objects
    .map((obj) => {
      const imageUrl = `/i/${encodeURIComponent(obj.key)}`;
      const key = escapeHtml(obj.key);
      return `<tr>
<td><img src="${imageUrl}" alt="${key}" style="max-height:120px;max-width:240px;object-fit:contain;border:1px solid #333" /></td>
<td><a href="${imageUrl}" target="_blank" rel="noreferrer">${key}</a></td>
<td>${obj.size.toLocaleString("en-US")} bytes</td>
<td>${escapeHtml(obj.uploaded.toISOString())}</td>
<td>
  <form method="post" action="/admin/delete" onsubmit="return confirm('Delete this image?');">
    <input type="hidden" name="key" value="${key}" />
    <input type="hidden" name="cursor" value="${escapeHtml(opts.cursor)}" />
    <input type="hidden" name="limit" value="${opts.pageSize}" />
    <button type="submit">Delete</button>
  </form>
</td>
</tr>`;
    })
    .join("\n");

  const nextLink = opts.nextCursor
    ? `<a href="/admin?cursor=${encodeURIComponent(opts.nextCursor)}&limit=${opts.pageSize}">Next page</a>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>SnapCache Admin</title>
</head>
<body style="font-family:sans-serif;background:#111;color:#f5f5f5;padding:24px">
  <h1>SnapCache Admin</h1>
  <p>Showing up to ${opts.pageSize} images per page.</p>
  <p><a href="/admin/logout" style="color:#8dc3ff">Log out</a></p>
  <form method="get" action="/admin" style="margin:12px 0">
    <label>Page size <input type="number" min="1" max="100" name="limit" value="${opts.pageSize}" /></label>
    <input type="hidden" name="cursor" value="${escapeHtml(opts.cursor)}" />
    <button type="submit">Update</button>
  </form>
  <table style="width:100%;border-collapse:collapse" border="1" cellpadding="8">
    <thead><tr><th>Preview</th><th>Key</th><th>Size</th><th>Uploaded</th><th>Action</th></tr></thead>
    <tbody>${mediaRows || `<tr><td colspan="5">No images found.</td></tr>`}</tbody>
  </table>
  <div style="margin-top:16px;display:flex;gap:16px;align-items:center">
    ${nextLink}
    <span style="opacity:.8">Current cursor: ${escapeHtml(opts.cursor || "(start)")}</span>
  </div>
</body>
</html>`;
}
