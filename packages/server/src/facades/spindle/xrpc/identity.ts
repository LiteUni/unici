import type { Hono } from "hono";
import { buildDidWebDocument } from "../../../crypto/jwt.ts";
import type { SpindleContext } from "../context.ts";

export function registerIdentityRoutes(app: Hono, ctx: SpindleContext): void {
  app.get("/.well-known/did.json", async (c) => {
    const identity = await ctx.getIdentity();
    if (!identity) {
      return c.json(
        { error: "SpindleNotConfigured", message: "Spindle DID identity is not configured" },
        404,
      );
    }
    return c.json(
      buildDidWebDocument({
        hostname: identity.hostname,
        publicKeyMultibase: identity.publicKeyMultibase,
        publicKeyJwk: identity.publicKeyJwk,
        serviceEndpoint: ctx.deps.config.publicBaseUrl,
      }),
    );
  });

  const healthHandler = (c: { json: (data: unknown) => Response }) =>
    c.json({
      status: "ok",
      service: "unici-spindle",
      did: ctx.getExpectedAudience(),
    });

  app.get("/_health", healthHandler);
  app.get("/xrpc/_health", healthHandler);
}
