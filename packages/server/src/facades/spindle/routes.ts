import { Hono } from "hono";
import { createCorsMiddleware, createSpindleContext, type SpindleDeps } from "./context.ts";
import { registerControlRoutes } from "./xrpc/control.ts";
import { registerIdentityRoutes } from "./xrpc/identity.ts";
import { registerLogRoutes } from "./xrpc/logs.ts";
import { registerPipelineRoutes } from "./xrpc/pipelines.ts";
import { registerRepoRoutes } from "./xrpc/repos.ts";
import { registerSecretRoutes } from "./xrpc/secrets.ts";

export function createSpindleRoutes(deps: SpindleDeps): Hono {
  const app = new Hono();
  const ctx = createSpindleContext(deps);
  const corsMiddleware = createCorsMiddleware();

  app.use("/.well-known/did.json", corsMiddleware);
  app.use("/_health", corsMiddleware);
  app.use("/xrpc/*", corsMiddleware);

  registerIdentityRoutes(app, ctx);
  registerControlRoutes(app, ctx);
  registerRepoRoutes(app, ctx);
  registerPipelineRoutes(app, ctx);
  registerSecretRoutes(app, ctx);
  registerLogRoutes(app, ctx);

  return app;
}
