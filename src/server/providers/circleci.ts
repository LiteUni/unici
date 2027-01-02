import * as v from "valibot";
import type { TrustTier } from "../../shared/protocol.ts";
import {
  assertSafePathSegment,
  assertSafeRepoSlug,
  normalizeExternalApiBaseUrl,
} from "../http/url.ts";
import {
  buildWorkerEnv,
  ProviderError,
  readHttpErrorMessage,
  type ComputeProvider,
  type ProviderCapabilities,
  type ProviderDispatchRequest,
  type ProviderDispatchResult,
} from "./provider.ts";

const defaultCircleCiBaseUrl = "https://circleci.com";

const circleCiPipelineResponseSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  number: v.optional(v.number()),
  state: v.optional(v.string()),
});

const circleCiWorkflowListSchema = v.object({
  items: v.array(
    v.object({
      id: v.pipe(v.string(), v.minLength(1)),
      status: v.optional(v.string()),
    }),
  ),
});

export interface CircleCiProviderConfig {
  id: string;
  token: string;
  projectSlug: string;
  definitionId?: string;
  defaultBranch?: string;
  runnerBranch?: string;
  resourceClassMacos?: string;
  resourceClassLinux?: string;
  trustTier?: readonly TrustTier[];
  capabilities?: ProviderCapabilities;
  allowedProjects?: readonly string[];
  baseUrl?: string;
  useLegacyPipeline?: boolean;
  allowInsecureLocalhost?: boolean;
  fetchImpl?: typeof fetch;
}

const activeWorkflowStatuses = new Set(["running", "on_hold", "failing", "unauthorized"]);

function selectResourceClass(system: string, config: CircleCiProviderConfig): string {
  if (system.endsWith("-darwin")) {
    return config.resourceClassMacos ?? "m4pro.medium";
  }
  return config.resourceClassLinux ?? "medium";
}

export function createCircleCiProvider(config: CircleCiProviderConfig): ComputeProvider {
  const baseUrl = normalizeExternalApiBaseUrl(
    config.baseUrl ?? defaultCircleCiBaseUrl,
    `circleci provider ${config.id}`,
    { allowInsecureLocalhost: config.allowInsecureLocalhost },
  );
  const projectSlug = assertSafeRepoSlug(config.projectSlug, `circleci projectSlug (${config.id})`);
  const fetchImpl = config.fetchImpl ?? fetch;
  const trustTier = config.trustTier ?? ["trusted_only"];
  const capabilities: ProviderCapabilities = config.capabilities ?? {
    systems: ["aarch64-darwin", "x86_64-linux"],
    maxMemoryMb: 16_384,
    maxDiskGb: 80,
    maxTimeoutSec: 3600,
    priority: 20,
  };
  const authHeaders = {
    "circle-token": config.token,
    "content-type": "application/json",
    accept: "application/json",
  };

  return {
    id: config.id,
    kind: "circleci",
    capabilities,
    trustTier,
    ...(config.allowedProjects && config.allowedProjects.length > 0
      ? { allowedProjects: config.allowedProjects }
      : {}),

    async dispatch(request: ProviderDispatchRequest): Promise<ProviderDispatchResult> {
      const workerEnv = buildWorkerEnv(request);
      const resourceClass = selectResourceClass(request.system, config);
      const runnerBranch = config.runnerBranch?.trim();
      const branch =
        runnerBranch && runnerBranch.length > 0
          ? runnerBranch
          : request.gitRef?.startsWith("refs/heads/")
            ? request.gitRef.slice("refs/heads/".length)
            : (config.defaultBranch ?? "main");
      const parameters: Record<string, string | boolean> = {
        unici_dispatch: true,
        unici_resource_class: resourceClass,
        unici_server_url: workerEnv.UNICI_SERVER_URL!,
        unici_attempt_id: workerEnv.UNICI_ATTEMPT_ID!,
        unici_claim_token: workerEnv.UNICI_CLAIM_TOKEN!,
        unici_project_slug: workerEnv.UNICI_PROJECT_SLUG!,
        unici_commit_sha: workerEnv.UNICI_COMMIT_SHA ?? "",
        unici_git_ref: workerEnv.UNICI_GIT_REF ?? "",
      };
      const useRunEndpoint = !config.useLegacyPipeline && config.definitionId !== undefined;
      const endpoint = useRunEndpoint
        ? `${baseUrl}/api/v2/project/${projectSlug}/pipeline/run`
        : `${baseUrl}/api/v2/project/${projectSlug}/pipeline`;
      const body = useRunEndpoint
        ? {
            definition_id: config.definitionId,
            config: { branch },
            checkout: { branch },
            parameters,
          }
        : {
            branch,
            parameters,
          };

      const response = await fetchImpl(endpoint, {
        method: "POST",
        redirect: "manual",
        headers: authHeaders,
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        throw new ProviderError({
          providerId: config.id,
          httpStatus: response.status,
          message: `CircleCI dispatch failed: ${await readHttpErrorMessage(response)}`,
        });
      }
      const parsed = v.safeParse(circleCiPipelineResponseSchema, await response.json());
      if (!parsed.success) {
        throw new ProviderError({
          providerId: config.id,
          message: `CircleCI dispatch returned unexpected response shape`,
          retryable: false,
        });
      }
      return {
        externalRunId: parsed.output.id,
        runnerName: `circleci:${resourceClass}`,
      };
    },

    async cancel(externalRunId: string): Promise<void> {
      const pipelineId = assertSafePathSegment(externalRunId, "circleci pipelineId");
      const listResp = await fetchImpl(`${baseUrl}/api/v2/pipeline/${pipelineId}/workflow`, {
        method: "GET",
        redirect: "manual",
        headers: authHeaders,
      });
      if (!listResp.ok) {
        throw new ProviderError({
          providerId: config.id,
          httpStatus: listResp.status,
          message: `CircleCI workflow lookup failed: ${await readHttpErrorMessage(listResp)}`,
        });
      }
      const parsed = v.safeParse(circleCiWorkflowListSchema, await listResp.json());
      if (!parsed.success) {
        throw new ProviderError({
          providerId: config.id,
          message: "CircleCI workflow list returned unexpected response shape",
          retryable: false,
        });
      }
      for (const workflow of parsed.output.items) {
        if (workflow.status && !activeWorkflowStatuses.has(workflow.status)) {
          continue;
        }
        const workflowId = assertSafePathSegment(workflow.id, "circleci workflowId");
        const cancelResp = await fetchImpl(`${baseUrl}/api/v2/workflow/${workflowId}/cancel`, {
          method: "POST",
          redirect: "manual",
          headers: authHeaders,
        });
        if (!cancelResp.ok && cancelResp.status !== 404 && cancelResp.status !== 409) {
          throw new ProviderError({
            providerId: config.id,
            httpStatus: cancelResp.status,
            message: `CircleCI workflow cancel failed: ${await readHttpErrorMessage(cancelResp)}`,
          });
        }
      }
    },
  };
}
