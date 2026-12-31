import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/entry/cloudflare.ts" with { type: "cf-worker" };

interface UniciDeployEnv {
  UNICI_WORKER_NAME?: string;
  UNICI_CUSTOM_DOMAIN?: string;
  UNICI_D1_NAME?: string;
  UNICI_D1_DATABASE_ID?: string;
  UNICI_CRON_SCHEDULE?: string;
  LIBSQL_URL?: string;
  UNICI_LIBSQL_URL?: string;
}

function readLocalEnvFiles(dir: string): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = {};
  for (const filename of [".env", ".env.local"]) {
    const filePath = join(dir, filename);
    if (!existsSync(filePath)) {
      continue;
    }
    Object.assign(merged, parseEnv(readFileSync(filePath, "utf8")));
  }
  return merged;
}

function normalizeDomain(raw: string): string {
  let value = raw.trim();
  const lower = value.toLowerCase();
  if (lower.startsWith("https://")) {
    value = value.slice("https://".length);
  } else if (lower.startsWith("http://")) {
    value = value.slice("http://".length);
  }
  for (const separator of ["/", "?", "#"]) {
    const index = value.indexOf(separator);
    if (index !== -1) {
      value = value.slice(0, index);
    }
  }
  return value.trim();
}

export default defineConfig(({ mode }) => {
  // Keep vitest bound to Miniflare's local D1 instance regardless of ambient shell env vars
  const env: UniciDeployEnv =
    mode === "test" ? {} : { ...readLocalEnvFiles(import.meta.dirname), ...process.env };
  const workerName = env.UNICI_WORKER_NAME?.trim() || "unici";
  const libsqlUrl = env.LIBSQL_URL?.trim() || env.UNICI_LIBSQL_URL?.trim();
  const d1Name = env.UNICI_D1_NAME?.trim() || "unici";
  const d1DatabaseId = env.UNICI_D1_DATABASE_ID?.trim();
  const cronSchedule = env.UNICI_CRON_SCHEDULE?.trim() || "* * * * *";
  const domains = (env.UNICI_CUSTOM_DOMAIN ?? "")
    .split(",")
    .map(normalizeDomain)
    .filter((domain) => domain.length > 0);

  if (libsqlUrl && d1DatabaseId) {
    throw new Error("Configure either D1 (UNICI_D1_DATABASE_ID) or libSQL (LIBSQL_URL), not both");
  }

  return {
    worker: {
      name: workerName,
      compatibilityDate: "2026-12-17",
      entrypoint,
      ...(domains.length > 0 ? { domains } : {}),
      assets: {
        htmlHandling: "none",
        notFoundHandling: "none",
      },
      exports: {
        LogStreamDO: exports.durableObject({ storage: "sqlite" }),
      },
      triggers: [triggers.scheduled({ schedule: cronSchedule })],
      env: {
        ASSETS: bindings.assets(),
        DB: libsqlUrl
          ? undefined
          : bindings.d1({
              name: d1Name,
              ...(d1DatabaseId ? { id: d1DatabaseId } : {}),
            }),
        LOG_STREAM: bindings.durableObject({
          worker: workerName,
          exportName: "LogStreamDO",
        }),
      },
    },
  };
});
