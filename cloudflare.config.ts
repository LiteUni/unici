import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/entry/cloudflare.ts" with { type: "cf-worker" };

const workerName = process.env.UNICI_WORKER_NAME ?? "unici";
const libsqlUrl = process.env.LIBSQL_URL;
const d1Name = process.env.UNICI_D1_NAME ?? "unici";
const d1DatabaseId = process.env.UNICI_D1_DATABASE_ID;
const cronSchedule = process.env.UNICI_CRON_SCHEDULE ?? "* * * * *";

export default defineConfig({
  worker: {
    name: workerName,
    compatibilityDate: "2026-12-17",
    entrypoint,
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
      LIBSQL_URL: libsqlUrl ? bindings.text(libsqlUrl) : undefined,
      LOG_STREAM: bindings.durableObject({
        worker: workerName,
        exportName: "LogStreamDO",
      }),
    },
  },
});
