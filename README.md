# unici

`unici` is a serverless-first Nix Meta-CI server written in TypeScript and Hono. It accepts build plans and logs from GitHub Actions and Tangled Spindle, routes retryable infrastructure failures to external compute providers, and serves both Hydra-compatible JSON/HTML views and `org.tangled.*` XRPC endpoints.

## Runtimes

- Cloudflare Workers (`src/entry/cloudflare.ts`, configured in `cloudflare.config.ts`) with D1 or libSQL storage, Workers Static Assets for `/styles.css`, and WebSocket hibernation via `LogStreamDO` (`src/server/do/log-stream.ts`).
- Node.js 24+ (`src/entry/node.ts` and `unici serve`) with `node:sqlite` or libSQL storage and an in-memory log stream hub.
- Generic Fetch runtimes (`src/entry/web.ts`) via `createWebApp`.

## Quick Start

Enter the development shell (or use Node.js 24+ with `pnpm`), install dependencies, and run checks:

```sh
pnpm install --frozen-lockfile
pnpm run build:action
pnpm run check
pnpm run build
```

Run locally with SQLite:

```sh
pnpm run serve
```

Apply database migrations and generate a Spindle keypair and HMAC claim secret with the CLI (`src/cli/index.ts`):

```sh
node ./src/cli/index.ts migrate --db-path ./unici.db
node ./src/cli/index.ts keygen --hostname ci.example.com
```

## Configuration

All runtime environment variables are parsed and validated by `loadServerConfig` in `src/server/config/config.ts` (`ServerRuntimeEnv`). Storage defaults to D1 on Workers when `LIBSQL_URL` is unset and switches to libSQL when `LIBSQL_URL` is set (`LIBSQL_AUTH_TOKEN` carries credentials separately).

Deploy configuration for Cloudflare Workers lives in `cloudflare.config.ts` and `.github/workflows/deploy.yml`. Deployment runs on `workflow_dispatch` or when repository variable `UNICI_DEPLOY` is `'true'`.

Nix packaging and the systemd service module live in `flake.nix` and `nix/nixos-module.nix` (`services.unici`).

## GitHub Action

Reference the composite/Node action defined in `action.yml` after building `action/dist/*.mjs` with `pnpm run build:action`. It requests a GitHub Actions OIDC token (`id-token: write`), submits evaluation plans to `/api/v1/ingest/plan`, streams bounded build logs to `/api/v1/ingest/events`, and reports final outcomes to `/api/v1/ingest/complete`.

## License

MIT. See `package.json` (`license`).
