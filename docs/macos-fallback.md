# Cloud macOS fallback

When a GitHub Actions macOS job fails due to a retryable infrastructure error (such as `runner_not_acquired`, `execution_timeout`, or `runner_lost`), `unici` can dispatch a replacement attempt to Cirrus CI, CircleCI, or Codemagic.

## 1. Create and install the GitHub App

Grant the app these repository permissions:

- **Checks**: Read and write (check-run annotations and status projection).
- **Contents**: Read-only (reading `.unici.toml` and `flake.lock`).
- **Actions**: Read-only (reading workflow run trigger context for fork PR isolation).
- **Metadata**: Read-only.

Subscribe the app webhook to:

- `workflow_job`
- `workflow_run`
- `push`
- `pull_request`
- `check_run`

Point the webhook URL to `https://<your-unici-host>/api/v1/webhooks/github` and set a webhook secret.

## 2. Configure the server

Set these environment variables (parsed by `loadServerConfig` in `src/server/config/config.ts`):

- `UNICI_PUBLIC_BASE_URL`: public base URL of your `unici` server.
- `UNICI_ALLOWED_OWNERS`: comma-separated list or JSON array of allowed GitHub owners.
- `UNICI_GITHUB_APP_ID`: GitHub App numeric ID.
- `UNICI_GITHUB_APP_PRIVATE_KEY`: GitHub App PEM private key (`\n` escapes are normalized).
- `UNICI_GITHUB_INSTALLATION_ID`: optional default installation ID.
- `UNICI_GITHUB_WEBHOOK_SECRET`: secret configured on the GitHub App webhook.
- `UNICI_CLAIM_SECRET`: HMAC secret used to sign worker claim tokens (generate with `unici keygen`).

Configure cloud providers via `UNICI_PROVIDERS_JSON` and supply their token env vars alongside the deployment (for NixOS or container deployments, pass provider tokens via `UNICI_EXTRA_SECRETS_JSON` or secret env files).

Each entry matches `providerConfigSchema` (`src/server/config/config.ts`). Set `projects` (or `metadata.projects` as a comma-separated fallback) to scope a provider to specific repositories so one repo's failure never dispatches into another repo's CI pipeline. For `circleci`, when `projects` is omitted and `metadata.projectSlug` starts with `gh/` or `github/`, the scheduler infers the single repository after that prefix.

```json
[
  {
    "id": "cirrus-macos",
    "kind": "cirrus",
    "enabled": true,
    "trustTiers": ["trusted_only"],
    "systems": ["aarch64-darwin"],
    "projects": ["acme/widgets"],
    "tokenEnv": "CIRRUS_TOKEN",
    "metadata": {
      "repositoryId": "123456789",
      "macosInstanceImage": "ghcr.io/cirruslabs/macos-sequoia-base:latest",
      "priority": "20"
    }
  },
  {
    "id": "circleci-macos",
    "kind": "circleci",
    "enabled": true,
    "trustTiers": ["trusted_only"],
    "systems": ["aarch64-darwin"],
    "tokenEnv": "CIRCLECI_TOKEN",
    "metadata": {
      "projectSlug": "gh/acme/widgets",
      "definitionId": "00000000-0000-0000-0000-000000000000",
      "resourceClassMacos": "m4pro.medium",
      "priority": "30"
    }
  },
  {
    "id": "codemagic-macos",
    "kind": "codemagic",
    "enabled": true,
    "trustTiers": ["trusted_only"],
    "systems": ["aarch64-darwin"],
    "projects": ["acme/widgets"],
    "tokenEnv": "CODEMAGIC_TOKEN",
    "metadata": {
      "appId": "codemagic-app-id",
      "workflowId": "unici-fallback",
      "priority": "40"
    }
  }
]
```

Every provider receives `UNICI_SERVER_URL`, `UNICI_ATTEMPT_ID`, `UNICI_CLAIM_TOKEN`, `UNICI_PROJECT_SLUG`, `UNICI_COMMIT_SHA`, and `UNICI_GIT_REF` (Cirrus emits them in inline YAML and bootstraps checkout + Nix when `workerCommand` is unset; CircleCI sends `checkout.sha` and `unici_commit_sha` on `/pipeline/run`; Codemagic passes them in `environment.variables`).

## 3. Add `.unici.toml` to each repository

Schema validation lives in `parseUniciToml` (`src/shared/config-schema.ts`).

### Nix flake repository

```toml
[eval]
attr_roots = ["hydraJobs", "checks", "packages"]

[fallback]
enabled = true
systems = ["aarch64-darwin"]
triggers = ["push", "pull_request"]
exclude_workflows = ["release"]
```

When a synthetic GitHub Actions fallback attempt runs `unici run-attempt` against a repository with `flake.nix` and no `[fallback].command`, it probes `hydraJobs.<system>` first and falls back to `checks.<system>` and `packages.<system>`, calls `POST /api/v1/attempts/expand-plan`, builds uncached derivations with `nix build --keep-going --log-format internal-json`, streams status and logs via `POST /api/v1/attempts/events`, and pushes realised outputs for `trusted_only` attempts when write credentials are issued.

### Non-Nix command job

```toml
[fallback]
enabled = true
systems = ["aarch64-darwin"]
command = "swift test"
```

When `[fallback].command` is set, `unici run-attempt` runs `sh -lc <command>` and reports exit status and logs directly without invoking Nix.

## 4. Provider workflow setup

- **Cirrus CI**: `createCirrusProvider` (`src/server/providers/cirrus.ts`) submits an inline `configOverride` via GraphQL that checks out `UNICI_COMMIT_SHA`, installs Nix with the Determinate Nix installer if missing, sources `nix-daemon.sh`, and runs `unici run-attempt`.
- **CircleCI**: Define a pipeline matching `metadata.definitionId` that runs `unici run-attempt` with `UNICI_SERVER_URL=$unici_server_url`, `UNICI_ATTEMPT_ID=$unici_attempt_id`, and `UNICI_CLAIM_TOKEN=$unici_claim_token`.
- **Codemagic**: Define a workflow matching `metadata.workflowId` that checks out `$UNICI_COMMIT_SHA` (fetching if shallow), ensures `nix` and `unici` are available, and runs `unici run-attempt`.

## Troubleshooting

- **Repository default branch treated as sandboxed**: `confirmGitHubRepoMetadata` (`src/server/ingest/github-projects.ts`) confirms `default_branch` via the GitHub REST API before `deriveOidcTrustTier` runs (`src/server/ingest/github-oidc.ts`). Verified webhooks also update `default_branch_confirmed` via `updateProjectDefaultBranch` (`src/server/db/repository.ts`). For private repositories, ensure `UNICI_GITHUB_APP_ID` and `UNICI_GITHUB_APP_PRIVATE_KEY` are configured.
- **No eligible provider**: Check `projects` scoping, `systems`, `trustTiers`, and `provider_cooldowns` rows (`selectEligibleProviders` in `src/server/scheduler/router.ts`).
- **Synthetic fallback fails immediately**: Verify the repository either contains `flake.nix` or sets `[fallback].command` in `.unici.toml` (`runSyntheticFallbackAttempt` in `src/cli/commands/run-attempt.ts`).
