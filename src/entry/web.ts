import { createApp, type AppDeps } from "../server/app.ts";
import { loadServerConfig, type ServerRuntimeEnv } from "../server/config/config.ts";
import { InMemoryLogStreamHub } from "../server/do/log-stream.ts";

export interface WebAppOptions extends Omit<AppDeps, "config"> {
  env: ServerRuntimeEnv;
}

export function createWebApp(options: WebAppOptions): {
  fetch: (request: Request) => Response | Promise<Response>;
  logStreamHub: InMemoryLogStreamHub | undefined;
} {
  const config = loadServerConfig(options.env);
  const envMap = options.env as Readonly<Record<string, string | undefined>>;
  const ownLogStreamHub = options.logStreamHub ? undefined : new InMemoryLogStreamHub();
  const app = createApp({
    ...options,
    config,
    envLookup: options.envLookup ?? ((name) => envMap[name]),
    logStreamHub: options.logStreamHub ?? ownLogStreamHub,
  });

  return {
    fetch: (request: Request) => app.fetch(request),
    logStreamHub: ownLogStreamHub,
  };
}
