import { Hono } from "hono";
import { HttpError, describeError } from "./lib/errors";
import { json, notFound } from "./lib/http";
import { handleUpload } from "./routes/upload";
import { handleGetMedia } from "./routes/media";
import { registerAdminRoutes } from "./routes/admin";
import type { Env } from "./types";

const app = new Hono<{ Bindings: Env }>();

app.use("*", async (c, next) => {
  if (!c.env.MEDIA_BUCKET) {
    throw new HttpError(500, "MEDIA_BUCKET binding is not configured");
  }
  await next();
});

app.get("/healthz", (c) => c.json({ ok: true }));
app.post("/upload", async (c) => handleUpload(c.req.raw, c.env));
app.get("/i/:id", async (c) => {
  const id = c.req.param("id");
  return id ? handleGetMedia(c.req.raw, c.env, id) : notFound();
});

registerAdminRoutes(app);
app.notFound(() => notFound());

app.onError((error, c) => {
  if (error instanceof HttpError) {
    if (error.status >= 500) {
      console.error("Request failed with HttpError", {
        method: c.req.method,
        url: c.req.url,
        status: error.status,
        message: error.message,
      });
    }

    return json({ error: error.message }, { status: error.status });
  }

  console.error("Unhandled request error", {
    method: c.req.method,
    url: c.req.url,
    error: describeError(error),
  });
  return json({ error: "Internal Server Error" }, { status: 500 });
});

export default app;
