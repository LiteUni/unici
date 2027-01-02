import type { Context } from "hono";
import { isAsciiDigits } from "@unici/shared";
import type { SqlDatabase } from "../../db/database.ts";
import { respondSpaHtml, type SpaHtmlLoader } from "../../http/spa.ts";

export const defaultMaxQueryLimit = 100;

function parseQuality(part: string): number {
  const segments = part.split(";").slice(1);
  for (const segment of segments) {
    const trimmed = segment.trim().toLowerCase();
    if (trimmed.startsWith("q=")) {
      const value = Number(trimmed.slice(2));
      if (Number.isFinite(value) && value >= 0 && value <= 1) {
        return value;
      }
      return 0;
    }
  }
  return 1;
}

export function wantsJson(c: Context): boolean {
  const format = c.req.query("format");
  if (format === "json") {
    return true;
  }
  if (format === "html") {
    return false;
  }
  const accept = c.req.header("accept");
  if (!accept) {
    return false;
  }
  let jsonQuality = 0;
  let htmlQuality = 0;
  for (const rawRange of accept.split(",")) {
    const range = rawRange.trim().toLowerCase();
    const mediaType = range.split(";")[0]?.trim() ?? "";
    const quality = parseQuality(range);
    if (mediaType === "application/json") {
      jsonQuality = Math.max(jsonQuality, quality);
    } else if (mediaType === "text/html" || mediaType === "application/xhtml+xml") {
      htmlQuality = Math.max(htmlQuality, quality);
    }
  }
  return jsonQuality > 0 && jsonQuality >= htmlQuality;
}

export function decodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function parsePositiveLimit(
  raw: string | undefined,
  fallback: number,
  maxLimit = defaultMaxQueryLimit,
): number | null {
  if (raw === undefined || raw.length === 0) {
    return fallback;
  }
  if (!isAsciiDigits(raw)) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    return null;
  }
  return Math.min(value, maxLimit);
}

export function parseNonNegativeInt(raw: string | undefined, fallback: number): number | null {
  if (raw === undefined || raw.length === 0) {
    return fallback;
  }
  if (!isAsciiDigits(raw)) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value;
}

export function parseOptionalQuery(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isAmbiguousHydraIdError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Ambiguous Hydra numeric id ");
}

export async function resolveEntityId(
  resolver: (db: SqlDatabase, rawId: string) => Promise<string | null>,
  db: SqlDatabase,
  rawId: string,
  entityLabel: string,
): Promise<{ ok: true; id: string } | { ok: false; status: 404 | 409; message: string }> {
  try {
    const id = await resolver(db, rawId);
    if (!id) {
      return { ok: false, status: 404, message: `${entityLabel} "${rawId}" was not found.` };
    }
    return { ok: true, id };
  } catch (error) {
    if (isAmbiguousHydraIdError(error)) {
      return {
        ok: false,
        status: 409,
        message: `${entityLabel} numeric id "${rawId}" is ambiguous.`,
      };
    }
    throw error;
  }
}

export function respondNegotiatedError(
  c: Context,
  loadSpaHtml: SpaHtmlLoader | undefined,
  status: 400 | 404 | 409,
  message: string,
): Response | Promise<Response> {
  c.header("Vary", "Accept");
  if (wantsJson(c)) {
    return c.json({ error: message }, status);
  }
  return respondSpaHtml(c, loadSpaHtml, status);
}
