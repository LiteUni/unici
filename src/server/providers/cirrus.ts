import * as v from "valibot";
import type { TrustTier } from "../../shared/protocol.ts";
import { normalizeExternalApiBaseUrl } from "../http/url.ts";
import {
  buildWorkerEnv,
  ProviderError,
  readHttpErrorMessage,
  type ComputeProvider,
  type ProviderCapabilities,
  type ProviderDispatchRequest,
  type ProviderDispatchResult,
} from "./provider.ts";

const defaultCirrusBaseUrl = "https://api.cirrus-ci.com";

const createBuildMutation = `mutation CreateBuild($input: RepositoryCreateBuildInput!) {
  createBuild(input: $input) {
    build {
      id
      status
    }
  }
}`;

const buildTasksQuery = `query GetBuildTasks($id: ID!) {
  build(id: $id) {
    tasks {
      id
      status
    }
  }
}`;

const abortTaskMutation = `mutation AbortTask($input: TaskAbortInput!) {
  abortTask(input: $input) {
    task {
      id
      status
    }
  }
}`;

const cirrusCreateBuildResponseSchema = v.object({
  data: v.optional(
    v.nullable(
      v.object({
        createBuild: v.optional(
          v.nullable(
            v.object({
              build: v.object({
                id: v.pipe(v.string(), v.minLength(1)),
                status: v.optional(v.string()),
              }),
            }),
          ),
        ),
      }),
    ),
  ),
  errors: v.optional(v.array(v.object({ message: v.string() }))),
});

const cirrusBuildTasksResponseSchema = v.object({
  data: v.optional(
    v.nullable(
      v.object({
        build: v.optional(
          v.nullable(
            v.object({
              tasks: v.array(
                v.object({
                  id: v.pipe(v.string(), v.minLength(1)),
                  status: v.optional(v.string()),
                }),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
  errors: v.optional(v.array(v.object({ message: v.string() }))),
});

const cirrusAbortTaskResponseSchema = v.object({
  errors: v.optional(v.array(v.object({ message: v.string() }))),
});

export interface CirrusProviderConfig {
  id: string;
  token: string;
  repositoryId: string;
  defaultBranch?: string;
  macosInstanceImage?: string;
  linuxContainerImage?: string;
  workerCommand?: string;
  trustTier?: readonly TrustTier[];
  capabilities?: ProviderCapabilities;
  allowedProjects?: readonly string[];
  baseUrl?: string;
  allowInsecureLocalhost?: boolean;
  fetchImpl?: typeof fetch;
}

const terminalCirrusTaskStatuses = new Set(["COMPLETED", "FAILED", "ABORTED", "SKIPPED", "PAUSED"]);

export function buildCirrusInlineYaml(
  request: ProviderDispatchRequest,
  config: CirrusProviderConfig,
): string {
  const workerEnv = buildWorkerEnv(request);
  const timeoutSec = Math.max(Math.min(request.requiredTimeoutSec, 7200), 60);
  const lines = [
    "task:",
    `  name: ${JSON.stringify(`unici-${request.attemptId}`)}`,
    `  timeout_in: ${Math.ceil(timeoutSec / 60)}`,
    "  env:",
    `    UNICI_SERVER_URL: ${JSON.stringify(workerEnv.UNICI_SERVER_URL)}`,
    `    UNICI_ATTEMPT_ID: ${JSON.stringify(workerEnv.UNICI_ATTEMPT_ID)}`,
    `    UNICI_CLAIM_TOKEN: ${JSON.stringify(workerEnv.UNICI_CLAIM_TOKEN)}`,
    `    UNICI_PROJECT_SLUG: ${JSON.stringify(workerEnv.UNICI_PROJECT_SLUG)}`,
  ];
  if (workerEnv.UNICI_COMMIT_SHA) {
    lines.push(`    UNICI_COMMIT_SHA: ${JSON.stringify(workerEnv.UNICI_COMMIT_SHA)}`);
  }
  if (workerEnv.UNICI_GIT_REF) {
    lines.push(`    UNICI_GIT_REF: ${JSON.stringify(workerEnv.UNICI_GIT_REF)}`);
  }
  if (request.system.endsWith("-darwin")) {
    lines.push("  macos_instance:");
    lines.push(
      `    image: ${JSON.stringify(config.macosInstanceImage ?? "ghcr.io/cirruslabs/macos-sequoia-base:latest")}`,
    );
  } else {
    const cpu = request.requiredMemoryMb > 16_384 ? 8 : request.requiredMemoryMb > 8192 ? 4 : 2;
    const memoryGb = Math.max(Math.ceil(request.requiredMemoryMb / 1024), 4);
    lines.push("  container:");
    lines.push(`    image: ${JSON.stringify(config.linuxContainerImage ?? "nixos/nix:latest")}`);
    lines.push(`    cpu: ${cpu}`);
    lines.push(`    memory: ${memoryGb}G`);
  }
  // Source nix-daemon.sh again before invoking unici in case the runner isolates script items
  const scriptSteps = config.workerCommand
    ? [config.workerCommand]
    : [
        'if [ -n "${UNICI_COMMIT_SHA:-}" ]; then git rev-parse --verify "${UNICI_COMMIT_SHA}^{commit}" >/dev/null 2>&1 || git fetch --depth=1 origin "$UNICI_COMMIT_SHA"; git checkout --detach "$UNICI_COMMIT_SHA"; fi',
        'if ! command -v nix >/dev/null 2>&1; then curl --proto "=https" --tlsv1.2 -sSf -L https://install.determinate.systems/nix | sh -s -- install --no-confirm; fi',
        "if [ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ]; then . /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh; fi; unici run-attempt",
      ];
  lines.push("  script:");
  for (const step of scriptSteps) {
    lines.push(`    - ${JSON.stringify(step)}`);
  }
  return lines.join("\n");
}

export function createCirrusProvider(config: CirrusProviderConfig): ComputeProvider {
  const baseUrl = normalizeExternalApiBaseUrl(
    config.baseUrl ?? defaultCirrusBaseUrl,
    `cirrus provider ${config.id}`,
    { allowInsecureLocalhost: config.allowInsecureLocalhost },
  );
  const fetchImpl = config.fetchImpl ?? fetch;
  const trustTier = config.trustTier ?? ["trusted_only"];
  const capabilities: ProviderCapabilities = config.capabilities ?? {
    systems: ["aarch64-darwin", "x86_64-linux", "aarch64-linux"],
    maxMemoryMb: 32_768,
    maxDiskGb: 100,
    maxTimeoutSec: 7200,
    priority: 30,
  };
  const headers = {
    authorization: `Bearer ${config.token}`,
    "content-type": "application/json",
    accept: "application/json",
  };

  async function graphqlRequest(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<unknown> {
    const response = await fetchImpl(`${baseUrl}/graphql`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) {
      throw new ProviderError({
        providerId: config.id,
        httpStatus: response.status,
        message: `Cirrus GraphQL request failed: ${await readHttpErrorMessage(response)}`,
      });
    }
    return response.json();
  }

  return {
    id: config.id,
    kind: "cirrus",
    capabilities,
    trustTier,
    ...(config.allowedProjects && config.allowedProjects.length > 0
      ? { allowedProjects: config.allowedProjects }
      : {}),

    async dispatch(request: ProviderDispatchRequest): Promise<ProviderDispatchResult> {
      const branch = request.gitRef?.startsWith("refs/heads/")
        ? request.gitRef.slice("refs/heads/".length)
        : (config.defaultBranch ?? "main");
      const raw = await graphqlRequest(createBuildMutation, {
        input: {
          repositoryId: config.repositoryId,
          branch,
          clientMutationId: request.attemptId,
          configOverride: buildCirrusInlineYaml(request, config),
        },
      });
      const parsed = v.safeParse(cirrusCreateBuildResponseSchema, raw);
      if (!parsed.success) {
        throw new ProviderError({
          providerId: config.id,
          message: "Cirrus createBuild returned unexpected response shape",
          retryable: false,
        });
      }
      if (parsed.output.errors && parsed.output.errors.length > 0) {
        throw new ProviderError({
          providerId: config.id,
          message: `Cirrus createBuild error: ${parsed.output.errors[0]?.message ?? "unknown"}`,
          retryable: false,
        });
      }
      const buildId = parsed.output.data?.createBuild?.build.id;
      if (!buildId) {
        throw new ProviderError({
          providerId: config.id,
          message: "Cirrus createBuild did not return a build id",
          retryable: false,
        });
      }
      return {
        externalRunId: buildId,
        runnerName: `cirrus:${request.system}`,
      };
    },

    async cancel(externalRunId: string): Promise<void> {
      const rawTasks = await graphqlRequest(buildTasksQuery, { id: externalRunId });
      const parsedTasks = v.safeParse(cirrusBuildTasksResponseSchema, rawTasks);
      if (!parsedTasks.success) {
        throw new ProviderError({
          providerId: config.id,
          message: "Cirrus build lookup returned unexpected response shape",
          retryable: false,
        });
      }
      if (parsedTasks.output.errors && parsedTasks.output.errors.length > 0) {
        throw new ProviderError({
          providerId: config.id,
          message: `Cirrus build lookup error: ${parsedTasks.output.errors[0]?.message ?? "unknown"}`,
          retryable: false,
        });
      }
      const tasks = parsedTasks.output.data?.build?.tasks ?? [];
      for (const task of tasks) {
        if (task.status && terminalCirrusTaskStatuses.has(task.status)) {
          continue;
        }
        const abortRaw = await graphqlRequest(abortTaskMutation, {
          input: {
            clientMutationId: `abort-${task.id}`,
            taskId: task.id,
          },
        });
        const abortParsed = v.safeParse(cirrusAbortTaskResponseSchema, abortRaw);
        if (
          abortParsed.success &&
          abortParsed.output.errors &&
          abortParsed.output.errors.length > 0
        ) {
          throw new ProviderError({
            providerId: config.id,
            message: `Cirrus abortTask error: ${abortParsed.output.errors[0]?.message ?? "unknown"}`,
            retryable: false,
          });
        }
      }
    },
  };
}
