import * as v from "valibot";
import type { TrustTier } from "../../shared/protocol.ts";
import { assertSafePathSegment, normalizeExternalApiBaseUrl } from "../http/url.ts";
import {
  buildWorkerEnv,
  ProviderError,
  readHttpErrorMessage,
  type ComputeProvider,
  type ProviderCapabilities,
  type ProviderDispatchRequest,
  type ProviderDispatchResult,
} from "./provider.ts";

const defaultCodemagicBaseUrl = "https://codemagic.io";

const codemagicBuildResponseSchema = v.object({
  data: v.optional(
    v.nullable(
      v.object({
        id: v.pipe(v.string(), v.minLength(1)),
      }),
    ),
  ),
  buildId: v.optional(v.pipe(v.string(), v.minLength(1))),
  id: v.optional(v.pipe(v.string(), v.minLength(1))),
});

export interface CodemagicProviderConfig {
  id: string;
  token: string;
  appId: string;
  workflowId: string;
  defaultBranch?: string;
  runnerBranch?: string;
  trustTier?: readonly TrustTier[];
  capabilities?: ProviderCapabilities;
  allowedProjects?: readonly string[];
  baseUrl?: string;
  allowInsecureLocalhost?: boolean;
  fetchImpl?: typeof fetch;
}

export function createCodemagicProvider(config: CodemagicProviderConfig): ComputeProvider {
  const baseUrl = normalizeExternalApiBaseUrl(
    config.baseUrl ?? defaultCodemagicBaseUrl,
    `codemagic provider ${config.id}`,
    { allowInsecureLocalhost: config.allowInsecureLocalhost },
  );
  const appId = assertSafePathSegment(config.appId, `codemagic appId (${config.id})`);
  const fetchImpl = config.fetchImpl ?? fetch;
  const trustTier = config.trustTier ?? ["trusted_only"];
  const capabilities: ProviderCapabilities = config.capabilities ?? {
    systems: ["aarch64-darwin", "x86_64-linux"],
    maxMemoryMb: 16_384,
    maxDiskGb: 100,
    maxTimeoutSec: 3600,
    priority: 40,
  };
  const headers = {
    "x-auth-token": config.token,
    "content-type": "application/json",
    accept: "application/json",
  };

  return {
    id: config.id,
    kind: "codemagic",
    capabilities,
    trustTier,
    ...(config.allowedProjects && config.allowedProjects.length > 0
      ? { allowedProjects: config.allowedProjects }
      : {}),

    async dispatch(request: ProviderDispatchRequest): Promise<ProviderDispatchResult> {
      const workerEnv = buildWorkerEnv(request);
      const runnerBranch = config.runnerBranch?.trim();
      const branch =
        runnerBranch && runnerBranch.length > 0
          ? runnerBranch
          : request.gitRef?.startsWith("refs/heads/")
            ? request.gitRef.slice("refs/heads/".length)
            : (config.defaultBranch ?? "main");
      const response = await fetchImpl(`${baseUrl}/api/v3/apps/${appId}/builds`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: JSON.stringify({
          workflow_id: config.workflowId,
          branch,
          environment: {
            variables: workerEnv,
          },
        }),
      });
      if (!response.ok) {
        throw new ProviderError({
          providerId: config.id,
          httpStatus: response.status,
          message: `Codemagic dispatch failed: ${await readHttpErrorMessage(response)}`,
        });
      }
      const parsed = v.safeParse(codemagicBuildResponseSchema, await response.json());
      const externalRunId = parsed.success
        ? (parsed.output.data?.id ?? parsed.output.buildId ?? parsed.output.id)
        : undefined;
      if (!externalRunId) {
        throw new ProviderError({
          providerId: config.id,
          message: "Codemagic dispatch did not return a build id",
          retryable: false,
        });
      }
      return {
        externalRunId,
        runnerName: `codemagic:${config.workflowId}`,
      };
    },

    async cancel(externalRunId: string): Promise<void> {
      const buildId = assertSafePathSegment(externalRunId, "codemagic buildId");
      const response = await fetchImpl(`${baseUrl}/api/v3/builds/${buildId}/cancel`, {
        method: "POST",
        redirect: "manual",
        headers,
      });
      if (
        !response.ok &&
        response.status !== 204 &&
        response.status !== 404 &&
        response.status !== 409
      ) {
        throw new ProviderError({
          providerId: config.id,
          httpStatus: response.status,
          message: `Codemagic cancel failed: ${await readHttpErrorMessage(response)}`,
        });
      }
    },
  };
}
