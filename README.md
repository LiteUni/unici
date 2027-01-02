# unici

`unici` is a serverless-first Nix Meta-CI server written in TypeScript and Hono. It accepts build plans and logs from GitHub Actions and Tangled Spindle, routes retryable infrastructure failures to external compute providers, and serves both Hydra-compatible JSON/HTML views and `org.tangled.*` XRPC endpoints.

## Runtimes

- Cloudflare Workers (`packages/server/src/runtimes/cloudflare.ts`, configured in `cloudflare.config.ts`) with D1 or libSQL storage, Workers Static Assets serving `packages/web/dist`, and WebSocket hibernation via `LogStreamDO` (`packages/server/src/do/log-stream.ts`).
- Node.js 24+ (`packages/server/src/runtimes/node.ts` and `unici serve`) with `node:sqlite` or libSQL storage and an in-memory log stream hub.
- Generic Fetch runtimes (`packages/server/src/runtimes/web.ts`) via `createWebApp`.

## Workspace

- `packages/shared` (`@unici/shared`): domain schemas, `.unici.toml` validation, Nix log/eval parsers, HTTP helpers, and batch log reporter.
- `packages/server` (`@unici/server`): Hono API, Hydra/Spindle/GitHub facades, storage adapters, scheduler, and runtime entrypoints.
- `packages/web` (`@unici/web`): WinOnWeb SolidJS 2 workbench UI with `/`, `/projects`, `/pipelines`, `/infrastructure`, and `/settings` routes.
- `packages/cli` (`@unici/cli`): `unici` CLI (`serve`, `migrate`, `keygen`, `run-attempt`, `tee-log`).
- `packages/action` (`@unici/action`): GitHub Action entrypoints bundled into `action/dist/*.mjs`.

## Quick Start

Enter the development shell (or use Node.js 24+ with `pnpm`), install dependencies, and run checks:

```sh
pnpm install --frozen-lockfile
pnpm run build:action
pnpm run check
pnpm run build
```

Develop the web UI or run the server locally with SQLite:

```sh
pnpm run dev:web
pnpm run build:web
pnpm run serve
```

Apply database migrations and generate a Spindle keypair and HMAC claim secret with the CLI (`packages/cli/src/index.ts`):

```sh
node ./packages/cli/src/index.ts migrate --db-path ./unici.db
node ./packages/cli/src/index.ts keygen --hostname ci.example.com
```

## Configuration

All runtime environment variables are parsed and validated by `loadServerConfig` in `packages/server/src/config/config.ts` (`ServerRuntimeEnv`). Storage defaults to D1 on Workers when `LIBSQL_URL` is unset and switches to libSQL when `LIBSQL_URL` is set (`LIBSQL_AUTH_TOKEN` carries credentials separately). GitHub OIDC and webhook ingestion accept pre-registered enabled projects and repositories whose owner appears in `UNICI_ALLOWED_OWNERS` (comma-separated or JSON array, defaulting new auto-registered repositories to private visibility unless confirmed public).

Deploy configuration for Cloudflare Workers lives in `cloudflare.config.ts` (`pnpm run deploy`), reading `UNICI_WORKER_NAME`, `UNICI_CUSTOM_DOMAIN`, `UNICI_CRON_SCHEDULE`, and `UNICI_D1_NAME` / `UNICI_D1_DATABASE_ID` (when `LIBSQL_URL` is unset).

Nix packaging and the systemd service module live in `flake.nix` and `nix/nixos-module.nix` (`services.unici`).

## GitHub Action

Reference `action.yml` (`LiteUni/unici`) in a job with `id-token: write`, and pair it with `status/action.yml` (`LiteUni/unici/status`, `if: always()`) at the end of the job so the post step receives the real final `${{ job.status }}`. Prebuilt bundles are tracked in `action/dist/*.mjs` and verified against `pnpm run build:action` in `.github/workflows/ci.yml`.

Set `mode: auto` (default) to run `nix-eval-jobs` when `targets-file` or `flake.nix` is present and fall back to a synthetic job entry otherwise, `mode: nix` for Nix repositories (including `nix-actions` target arrays), or `mode: job` for non-Nix jobs. Matrix jobs in `job` mode share `GITHUB_JOB`, so pass a unique `job-name` per matrix leg (for example `check-${{ matrix.os }}-${{ matrix.node }}`) to avoid colliding on `job:gha:<runId>:<attempt>:<jobName>`.

For split plan-and-build workflows, pass `scheduled-targets-file` alongside `targets-file` to overlay uncached build selections, set `finalize: "false"` on the plan job so downstream jobs complete the evaluation on success (failures and cancellations still finalize), and pass `built-outputs-file` on the build job so `post` emits per-derivation terminal events in batches of up to 100. For cloud macOS fallback setup (CircleCI, Codemagic), see [docs/macos-fallback.md](docs/macos-fallback.md). See `action.yml` and `status/action.yml` for all inputs and outputs.

## License

MIT. See `package.json` (`license`).
