# Cloud macOS fallback

When a GitHub Actions macOS job fails due to a retryable infrastructure error (such as `runner_not_acquired`, `execution_timeout`, or `runner_lost`), `unici` can dispatch a replacement attempt to CircleCI or Codemagic.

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
- `check_suite`

Point the webhook URL to `https://<your-unici-host>/api/v1/webhooks/github` and set a webhook secret. Install the app on every account or organization you allow in `UNICI_ALLOWED_OWNERS`.

## 2. Configure the server

Set these environment variables (parsed by `loadServerConfig` in `packages/server/src/config/config.ts`):

- `UNICI_PUBLIC_BASE_URL`: public base URL of your `unici` server.
- `UNICI_ALLOWED_OWNERS`: comma-separated list or JSON array of allowed GitHub owners.
- `UNICI_GITHUB_APP_ID`: GitHub App numeric ID.
- `UNICI_GITHUB_APP_PRIVATE_KEY`: GitHub App PEM private key (`\n` escapes are normalized).
- `UNICI_GITHUB_INSTALLATION_ID`: optional default installation ID for single-account setups. Leave unset for multi-account setups so `unici` uses each webhook/binding installation ID or queries `GET /repos/{owner}/{repo}/installation` via `resolveRepoInstallationId` (`packages/server/src/facades/github-checks.ts`).
- `UNICI_GITHUB_WEBHOOK_SECRET`: secret configured on the GitHub App webhook.
- `UNICI_CLAIM_SECRET`: HMAC secret used to sign worker claim tokens (generate with `unici keygen`).

Configure cloud providers via `UNICI_PROVIDERS_JSON` and supply their token env vars alongside the deployment (for Workers deployments via workflow, pass provider tokens through `UNICI_EXTRA_SECRETS_JSON`; for NixOS or container deployments, use secret env files).

Each entry matches `providerConfigSchema` (`packages/server/src/config/config.ts`). Set `projects` (or `metadata.projects` as a comma-separated fallback) to scope a provider to specific repositories, or set `["*"]` to allow every repository admitted by `UNICI_ALLOWED_OWNERS`. When using a shared runner repository containing `.circleci/config.yml` and `codemagic.yaml`, set `metadata.runnerBranch` (for example `"master"`) so dispatches run the runner workflow from that branch while checking out the target repository and commit from `UNICI_PROJECT_SLUG` and `UNICI_COMMIT_SHA`.

```json
[
  {
    "id": "circleci-macos",
    "kind": "circleci",
    "enabled": true,
    "trustTiers": ["trusted_only"],
    "systems": ["aarch64-darwin"],
    "projects": ["*"],
    "tokenEnv": "CIRCLECI_TOKEN",
    "metadata": {
      "projectSlug": "gh/acme/unici",
      "definitionId": "00000000-0000-0000-0000-000000000000",
      "runnerBranch": "master",
      "resourceClassMacos": "m4pro.medium",
      "priority": "20"
    }
  },
  {
    "id": "codemagic-macos",
    "kind": "codemagic",
    "enabled": true,
    "trustTiers": ["trusted_only"],
    "systems": ["aarch64-darwin"],
    "projects": ["*"],
    "tokenEnv": "CODEMAGIC_TOKEN",
    "metadata": {
      "appId": "codemagic-app-id",
      "workflowId": "unici-fallback",
      "runnerBranch": "master",
      "priority": "40"
    }
  }
]
```

Provider APIs receive `UNICI_SERVER_URL`, `UNICI_ATTEMPT_ID`, `UNICI_CLAIM_TOKEN`, `UNICI_PROJECT_SLUG`, `UNICI_COMMIT_SHA`, and `UNICI_GIT_REF` (CircleCI passes them as pipeline parameters to `POST /api/v2/project/{projectSlug}/pipeline/run` with `config` and `checkout` pointing at `runnerBranch`; Codemagic passes them in `environment.variables` to `POST https://codemagic.io/api/v3/apps/{appId}/builds` with `workflow_id`).

## 3. Add `.unici.toml` to each repository

Schema validation lives in `parseUniciToml` (`packages/shared/src/config/schema.ts`).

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

## 4. Provider runner workflows

This repository provides shared runner definitions that check out `UNICI_PROJECT_SLUG` at `UNICI_COMMIT_SHA` (or `UNICI_GIT_REF`), install Determinate Nix when missing, and execute `nix run "path:${UNICI_RUNNER_DIR}" -- run-attempt`:

- **CircleCI** (`.circleci/config.yml`): Gate the `unici-fallback` workflow on `pipeline.parameters.unici_dispatch` so normal pushes do not consume credits. Create a pipeline definition referencing `.circleci/config.yml` and put its UUID in `metadata.definitionId`.
- **Codemagic** (`codemagic.yaml`): Defines the `unici-fallback` workflow on `mac_mini_m2` without a `triggering` block so only API calls start builds. Connect the runner repository in Codemagic and put its app ID in `metadata.appId`.

## Troubleshooting

- **Repository default branch treated as sandboxed**: `confirmGitHubRepoMetadata` (`packages/server/src/ingest/github-projects.ts`) confirms `default_branch` via the GitHub REST API before `deriveOidcTrustTier` runs (`packages/server/src/ingest/github-oidc.ts`). Verified webhooks also update `default_branch_confirmed` via `updateProjectDefaultBranch` (`packages/server/src/db/repository.ts`). For private repositories, ensure `UNICI_GITHUB_APP_ID` and `UNICI_GITHUB_APP_PRIVATE_KEY` are configured.
- **No eligible provider**: Check `projects` scoping (or `["*"]`), `systems`, `trustTiers`, and `provider_cooldowns` rows (`selectEligibleProviders` in `packages/server/src/scheduler/router.ts`).
- **Synthetic fallback fails immediately**: Verify the repository either contains `flake.nix` or sets `[fallback].command` in `.unici.toml` (`runSyntheticFallbackAttempt` in `packages/cli/src/commands/run-attempt/nix-build.ts`).
- **Tangled repo rejected by Spindle allowlist**: `UNICI_SPINDLE_ALLOWED_DIDS` accepts either the repo DID itself or the owner DID when the owner's PDS publishes a reciprocal `org.tangled.repo.declaration` record pointing to that repo DID (`verifyOwnerRepoDeclaration` in `packages/server/src/facades/spindle/manifest.ts`).
