import { Hono } from "hono";
import { registerAttemptReportingRoutes } from "./attempt-reporting-routes.ts";
import { registerAttemptLifecycleRoutes } from "./attempt-routes.ts";
import type { GithubIngestDeps } from "./auth.ts";
import { registerEventRoutes } from "./event-routes.ts";
import { registerPlanRoutes } from "./plan-routes.ts";

export function createGithubIngestRoutes(deps: GithubIngestDeps): Hono {
  const app = new Hono();
  registerPlanRoutes(app, deps);
  registerEventRoutes(app, deps);
  registerAttemptLifecycleRoutes(app, deps);
  registerAttemptReportingRoutes(app, deps);
  return app;
}
