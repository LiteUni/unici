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

const defaultCnbBaseUrl = "https://api.cnb.cool";

const cnbStartResponseSchema = v.object({
  sn: v.optional(v.pipe(v.string(), v.minLength(1))),
  buildLogUrl: v.optional(v.string()),
});

export interface CnbProviderConfig {
  id: string;
  token: string;
  projectSlug: string;
  defaultBranch?: string;
  eventPrefix?: string;
  image?: string;
  workerCommand?: string;
  trustTier?: readonly TrustTier[];
  capabilities?: ProviderCapabilities;
  allowedProjects?: readonly string[];
  baseUrl?: string;
  allowInsecureLocalhost?: boolean;
  fetchImpl?: typeof fetch;
}

function selectCnbTier(request: ProviderDispatchRequest): { suffix: string; cpus: number } {
  if (request.requiredMemoryMb > 32_768) {
    return { suffix: "xl", cpus: 32 };
  }
  if (request.requiredMemoryMb > 16_384) {
    return { suffix: "lg", cpus: 16 };
  }
  if (request.requiredMemoryMb > 8192) {
    return { suffix: "md", cpus: 8 };
  }
  return { suffix: "sm", cpus: 4 };
}

export function buildCnbInlineYaml(
  request: ProviderDispatchRequest,
  config: CnbProviderConfig,
): { event: string; yaml: string; cpus: number } {
  const tier = selectCnbTier(request);
  const eventPrefix = config.eventPrefix ?? "api_trigger";
  const event = `${eventPrefix}_${tier.suffix}`;
  const workerEnv = buildWorkerEnv(request);
  const command = config.workerCommand ?? "unici run-attempt";
  // Keep UNICI_CLAIM_TOKEN in the request-level env field rather than inline YAML
  const runnerLines = [
    "      runner:",
    `        cpus: ${tier.cpus}`,
    ...(request.system === "aarch64-linux"
      ? ["        tags:", '          - "cnb:arch:arm64:v8"']
      : []),
  ];
  const yaml = [
    "$:",
    `  ${JSON.stringify(event)}:`,
    `    - name: ${JSON.stringify(`unici-${request.attemptId}`)}`,
    ...runnerLines,
    "      docker:",
    `        image: ${JSON.stringify(config.image ?? "nixos/nix:latest")}`,
    "      env:",
    `        UNICI_SERVER_URL: ${JSON.stringify(workerEnv.UNICI_SERVER_URL)}`,
    `        UNICI_ATTEMPT_ID: ${JSON.stringify(workerEnv.UNICI_ATTEMPT_ID)}`,
    `        UNICI_PROJECT_SLUG: ${JSON.stringify(workerEnv.UNICI_PROJECT_SLUG)}`,
    ...(workerEnv.UNICI_COMMIT_SHA
      ? [`        UNICI_COMMIT_SHA: ${JSON.stringify(workerEnv.UNICI_COMMIT_SHA)}`]
      : []),
    ...(workerEnv.UNICI_GIT_REF
      ? [`        UNICI_GIT_REF: ${JSON.stringify(workerEnv.UNICI_GIT_REF)}`]
      : []),
    "      stages:",
    "        - name: run-attempt",
    `          script: ${JSON.stringify(command)}`,
  ].join("\n");
  return { event, yaml, cpus: tier.cpus };
}

export function createCnbProvider(config: CnbProviderConfig): ComputeProvider {
  const baseUrl = normalizeExternalApiBaseUrl(
    config.baseUrl ?? defaultCnbBaseUrl,
    `cnb provider ${config.id}`,
    { allowInsecureLocalhost: config.allowInsecureLocalhost },
  );
  const projectSlug = assertSafeRepoSlug(config.projectSlug, `cnb projectSlug (${config.id})`);
  const fetchImpl = config.fetchImpl ?? fetch;
  const trustTier = config.trustTier ?? ["trusted_only"];
  const capabilities: ProviderCapabilities = config.capabilities ?? {
    systems: ["x86_64-linux", "aarch64-linux"],
    maxMemoryMb: 65_536,
    maxDiskGb: 200,
    maxTimeoutSec: 7200,
    priority: 25,
  };
  const headers = {
    authorization: `Bearer ${config.token}`,
    "content-type": "application/json",
    accept: "application/json",
  };

  return {
    id: config.id,
    kind: "cnb",
    capabilities,
    trustTier,
    ...(config.allowedProjects && config.allowedProjects.length > 0
      ? { allowedProjects: config.allowedProjects }
      : {}),

    async dispatch(request: ProviderDispatchRequest): Promise<ProviderDispatchResult> {
      const branch = request.gitRef?.startsWith("refs/heads/")
        ? request.gitRef.slice("refs/heads/".length)
        : (config.defaultBranch ?? "main");
      const { event, yaml, cpus } = buildCnbInlineYaml(request, config);
      const response = await fetchImpl(`${baseUrl}/${projectSlug}/-/build/start`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: JSON.stringify({
          branch,
          ...(request.commitSha ? { sha: request.commitSha } : {}),
          event,
          config: yaml,
          env: buildWorkerEnv(request),
        }),
      });
      if (!response.ok) {
        throw new ProviderError({
          providerId: config.id,
          httpStatus: response.status,
          message: `CNB dispatch failed: ${await readHttpErrorMessage(response)}`,
        });
      }
      const parsed = v.safeParse(cnbStartResponseSchema, await response.json());
      if (!parsed.success || !parsed.output.sn) {
        throw new ProviderError({
          providerId: config.id,
          message: "CNB dispatch did not return a build sn",
          retryable: false,
        });
      }
      return {
        externalRunId: parsed.output.sn,
        runnerName: `cnb:${cpus}cpu`,
      };
    },

    async cancel(externalRunId: string): Promise<void> {
      const sn = assertSafePathSegment(externalRunId, "cnb build sn");
      const response = await fetchImpl(`${baseUrl}/${projectSlug}/-/build/stop/${sn}`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: JSON.stringify({ sn: externalRunId }),
      });
      if (!response.ok && response.status !== 404 && response.status !== 409) {
        throw new ProviderError({
          providerId: config.id,
          httpStatus: response.status,
          message: `CNB cancel failed: ${await readHttpErrorMessage(response)}`,
        });
      }
    },
  };
}
