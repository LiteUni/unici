import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { Hono } from "hono";

export const spaContentSecurityPolicy =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: https:; connect-src 'self' ws: wss:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export type SpaHtmlLoader = () => Promise<string | null> | string | null;

const defaultSpaFallbackHtml =
  '<!doctype html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>unici</title></head><body><div id="root"></div></body></html>';

const apiLikePrefixes = ["/api/", "/xrpc/", "/.well-known/"];

export function isApiLikePath(pathname: string): boolean {
  if (pathname === "/api" || pathname === "/xrpc" || pathname === "/healthz") {
    return true;
  }
  return apiLikePrefixes.some((prefix) => pathname.startsWith(prefix));
}

export async function respondSpaHtml(
  c: Context,
  loadSpaHtml: SpaHtmlLoader | undefined,
  status: ContentfulStatusCode = 200,
): Promise<Response> {
  const html = (loadSpaHtml ? await loadSpaHtml() : null) ?? defaultSpaFallbackHtml;
  c.header("Vary", "Accept");
  c.header("Content-Security-Policy", spaContentSecurityPolicy);
  return c.html(html, status);
}

export function createSpaRoutes(deps: { loadSpaHtml?: SpaHtmlLoader }): Hono {
  const app = new Hono();
  for (const path of ["/projects", "/pipelines", "/infrastructure", "/settings"]) {
    app.get(path, (c) => respondSpaHtml(c, deps.loadSpaHtml, 200));
  }
  return app;
}
