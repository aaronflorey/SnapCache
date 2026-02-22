import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { ADMIN_COOKIE_NAME } from "./constants";
import { HttpError } from "./errors";
import { safeEqual } from "./http";
import type { Env } from "../types";

export function requireApiKey(request: Request, env: Env): void {
  const supplied = request.headers.get("X-Api-Key") ?? "";
  const expected = env.UPLOAD_API_KEY ?? "";

  if (!expected) throw new HttpError(500, "Upload API key is not configured");
  if (!supplied || !safeEqual(supplied, expected)) throw new HttpError(401, "Unauthorized");
}

export function requireAdmin(c: Context<{ Bindings: Env }>): void {
  const expected = c.env.UPLOAD_API_KEY ?? "";
  if (!expected) throw new HttpError(500, "Upload API key is not configured");

  const cookie = getCookie(c, ADMIN_COOKIE_NAME) ?? "";
  if (!cookie || !safeEqual(cookie, expected)) {
    throw new HttpError(401, "Admin authentication required");
  }
}
