#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { completions } from "@clerc/plugin-completions";
import { cli, command, Types } from "clerc";
import { runKeygenCommand } from "./commands/keygen.ts";
import { runMigrateCommand } from "./commands/migrate.ts";
import { runAttemptCommand } from "./commands/run-attempt.ts";
import { runServeCommand } from "./commands/serve.ts";
import { runTeeLogCommand } from "./commands/tee-log.ts";

function splitCsvFlag(raw: string | undefined): string[] | undefined {
  if (!raw) {
    return undefined;
  }
  const items = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return items.length > 0 ? items : undefined;
}

export function createCli() {
  const teeLogCommand = command("tee-log", {
    description: "Read @nix internal-json logs from stdin, render human text, and stream to unici",
    flags: {
      server: { type: Types.String(), env: "UNICI_SERVER_URL", description: "Base unici URL" },
      evaluationId: {
        type: Types.String(),
        env: "UNICI_EVAL_ID",
        description: "Evaluation ID for ingest mode",
      },
      buildId: { type: Types.String(), description: "Optional build ID" },
      drvPath: { type: Types.String(), description: "Optional derivation path" },
      attemptId: {
        type: Types.String(),
        env: "UNICI_ATTEMPT_ID",
        description: "Optional attempt ID",
      },
      token: {
        type: Types.String(),
        env: "UNICI_CLAIM_TOKEN",
        description: "OIDC bearer token or attempt claim token",
      },
      oidc: {
        type: Boolean,
        default: false,
        description:
          "Mint and refresh GitHub Actions OIDC tokens from ACTIONS_ID_TOKEN_REQUEST_URL",
      },
      oidcAudience: {
        type: Types.String(),
        description: "Audience for GitHub Actions OIDC tokens (defaults to --server)",
      },
      mode: {
        type: Types.Enum("ingest", "attempt"),
        description: "Streaming endpoint mode",
      },
      stream: {
        type: Types.Enum("stdout", "stderr", "system"),
        default: "stdout",
        description: "Stream label recorded with uploaded chunks",
      },
      chunkBytes: {
        type: Types.Integer({ min: 1024, max: 65536 }),
        default: 65536,
        description: "Maximum UTF-8 chunk size in bytes",
      },
      flushIntervalMs: {
        type: Types.Integer({ min: 0 }),
        default: 2000,
        description: "Periodic flush interval in milliseconds",
      },
    },
    run: async (ctx) => {
      await runTeeLogCommand({
        serverUrl: ctx.flags.server,
        evaluationId: ctx.flags.evaluationId,
        buildId: ctx.flags.buildId,
        drvPath: ctx.flags.drvPath,
        attemptId: ctx.flags.attemptId,
        token: ctx.flags.token ?? ctx.terminal.env.UNICI_INGEST_TOKEN,
        oidc: ctx.flags.oidc,
        oidcAudience: ctx.flags.oidcAudience,
        env: ctx.terminal.env,
        mode: ctx.flags.mode,
        stream: ctx.flags.stream,
        chunkBytes: ctx.flags.chunkBytes,
        flushIntervalMs: ctx.flags.flushIntervalMs,
      });
    },
  });

  const runAttemptCliCommand = command("run-attempt", {
    description: "Claim and execute a fallback build attempt on an external CI worker",
    flags: {
      server: {
        type: Types.String(),
        env: "UNICI_SERVER_URL",
        required: true,
        description: "Base unici URL",
      },
      attemptId: {
        type: Types.String(),
        env: "UNICI_ATTEMPT_ID",
        required: true,
        description: "Assigned attempt identifier",
      },
      token: {
        type: Types.String(),
        env: "UNICI_CLAIM_TOKEN",
        required: true,
        description: "Signed attempt claim token",
      },
      flakeRef: { type: Types.String(), description: "Flake reference override" },
      command: {
        type: Types.String(),
        description: "Shell command override for synthetic fallback attempts",
      },
      attrRoots: {
        type: Types.String(),
        description: "Comma-separated flake attribute roots to evaluate",
      },
      targetsFile: { type: Types.String(), description: "Pre-evaluated targets JSON/JSONL path" },
      runnerName: { type: Types.String(), description: "Worker runner name" },
      providerId: { type: Types.String(), description: "Compute provider ID" },
      externalRunId: { type: Types.String(), description: "Provider job or build ID" },
      diskPath: { type: Types.String(), description: "Filesystem path sampled for disk metrics" },
    },
    run: async (ctx) => {
      const result = await runAttemptCommand({
        serverUrl: ctx.flags.server,
        attemptId: ctx.flags.attemptId,
        claimToken: ctx.flags.token,
        flakeRef: ctx.flags.flakeRef,
        command: ctx.flags.command,
        attrRoots: splitCsvFlag(ctx.flags.attrRoots),
        targetsFile: ctx.flags.targetsFile,
        runnerName: ctx.flags.runnerName,
        providerId: ctx.flags.providerId,
        externalRunId: ctx.flags.externalRunId,
        diskPath: ctx.flags.diskPath,
      });
      if (result.status !== "succeeded") {
        ctx.exit(1);
      }
    },
  });

  const migrateCommand = command("migrate", {
    description: "Apply pending SQLite or libSQL database migrations",
    flags: {
      dbPath: {
        type: Types.String(),
        env: "UNICI_SQLITE_PATH",
        description: "Local SQLite database file path",
      },
      libsqlUrl: {
        type: Types.String(),
        env: "LIBSQL_URL",
        description: "libSQL Hrana HTTP endpoint URL",
      },
      libsqlAuthToken: {
        type: Types.String(),
        env: "LIBSQL_AUTH_TOKEN",
        description: "libSQL auth token",
      },
      migrationsDir: {
        type: Types.String(),
        description: "Override directory containing SQL migration files",
      },
    },
    run: async (ctx) => {
      const result = await runMigrateCommand({
        dbPath: ctx.flags.dbPath,
        libsqlUrl: ctx.flags.libsqlUrl,
        libsqlAuthToken: ctx.flags.libsqlAuthToken,
        migrationsDir: ctx.flags.migrationsDir,
      });
      if (result.applied.length === 0) {
        ctx.terminal.stdout(`No pending migrations (${result.backend}).\n`);
      } else {
        ctx.terminal.stdout(`Applied ${result.applied.length} migration(s) (${result.backend}):\n`);
        for (const name of result.applied) {
          ctx.terminal.stdout(`- ${name}\n`);
        }
      }
    },
  });

  const keygenCommand = command("keygen", {
    description: "Generate a Spindle EC P-256 identity keypair and HMAC claim secret",
    flags: {
      hostname: {
        type: Types.String(),
        description: "Optional hostname for did:web:<hostname> summary",
      },
      json: {
        type: Boolean,
        default: false,
        description: "Emit the generated bundle as JSON",
      },
    },
    run: async (ctx) => {
      const bundle = await runKeygenCommand({ hostname: ctx.flags.hostname });
      if (ctx.flags.json) {
        ctx.terminal.stdout(`${JSON.stringify(bundle, null, 2)}\n`);
        return;
      }
      ctx.terminal.stdout(`DID key: ${bundle.didKey}\n`);
      if (bundle.didWeb !== null) {
        ctx.terminal.stdout(`DID web: ${bundle.didWeb}\n`);
      }
      ctx.terminal.stdout(`Public key multibase: ${bundle.publicKeyMultibase}\n`);
      ctx.terminal.stdout(`Claim secret: ${bundle.claimSecret}\n`);
      ctx.terminal.stdout(`Private key (PKCS#8 PEM):\n${bundle.privateKeyPem}\n`);
      ctx.terminal.stdout(`Public key (JWK): ${JSON.stringify(bundle.publicKeyJwk)}\n`);
    },
  });

  const serveCommand = command("serve", {
    description: "Start the unici HTTP server on Node.js",
    flags: {
      host: {
        type: Types.String(),
        env: "UNICI_HOST",
        default: "127.0.0.1",
        description: "Bind address",
      },
      port: {
        type: Types.Integer({ min: 1, max: 65535 }),
        env: "UNICI_PORT",
        default: 8787,
        description: "Bind TCP port",
      },
      dbPath: {
        type: Types.String(),
        env: "UNICI_SQLITE_PATH",
        description: "Local SQLite database path",
      },
      libsqlUrl: {
        type: Types.String(),
        env: "LIBSQL_URL",
        description: "libSQL Hrana HTTP URL",
      },
      publicUrl: {
        type: Types.String(),
        env: "UNICI_PUBLIC_BASE_URL",
        description: "Public base URL for OIDC and links",
      },
    },
    run: async (ctx) => {
      await runServeCommand({
        host: ctx.flags.host,
        port: ctx.flags.port,
        dbPath: ctx.flags.dbPath,
        libsqlUrl: ctx.flags.libsqlUrl,
        publicUrl: ctx.flags.publicUrl,
      });
    },
  });

  return cli({
    name: "unici",
    version: "0.1.0",
    description: "Serverless-first Nix Meta-CI CLI",
    commands: [
      teeLogCommand,
      runAttemptCliCommand,
      migrateCommand,
      keygenCommand,
      serveCommand,
      completions(),
    ],
  });
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

if (isEntryPoint) {
  await createCli().runMain();
}
