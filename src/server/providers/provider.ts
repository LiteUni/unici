import type { ProviderConfig } from "../config/config.ts";
import type { TrustTier } from "../../shared/protocol.ts";
import { createCircleCiProvider, type CircleCiProviderConfig } from "./circleci.ts";
import { createCirrusProvider, type CirrusProviderConfig } from "./cirrus.ts";
import { createCnbProvider, type CnbProviderConfig } from "./cnb.ts";
import { createCodemagicProvider, type CodemagicProviderConfig } from "./codemagic.ts";

export interface ProviderCapabilities {
  systems: readonly string[];
  requiredSystemFeatures?: readonly string[];
  maxMemoryMb: number;
  maxDiskGb: number;
  maxTimeoutSec: number;
  priority: number;
  costPerMinuteUsd?: number;
}

export interface ProviderDispatchRequest {
  attemptId: string;
  buildId: string;
  evaluationId: string;
  projectSlug: string;
  attrPath: string;
  system: string;
  drvPath: string;
  gitRef?: string | null;
  commitSha?: string | null;
  trustTier: TrustTier;
  requiredMemoryMb: number;
  requiredDiskGb: number;
  requiredTimeoutSec: number;
  serverUrl: string;
  claimToken: string;
}

export interface ProviderDispatchResult {
  externalRunId: string;
  runnerName?: string;
}

export interface ComputeProvider {
  readonly id: string;
  readonly kind: "circleci" | "cirrus" | "codemagic" | "cnb";
  readonly capabilities: ProviderCapabilities;
  readonly trustTier: readonly TrustTier[];
  readonly allowedProjects?: readonly string[];
  dispatch(request: ProviderDispatchRequest): Promise<ProviderDispatchResult>;
  cancel(externalRunId: string): Promise<void>;
}

export class ProviderError extends Error {
  readonly providerId: string;
  readonly httpStatus: number | undefined;
  readonly retryable: boolean;

  constructor(params: {
    providerId: string;
    message: string;
    httpStatus?: number;
    retryable?: boolean;
    cause?: unknown;
  }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = "ProviderError";
    this.providerId = params.providerId;
    this.httpStatus = params.httpStatus;
    this.retryable =
      params.retryable ??
      (params.httpStatus === 429 || (params.httpStatus !== undefined && params.httpStatus >= 500));
  }
}

export type ComputeProviderConfig =
  | ({ kind: "circleci" } & CircleCiProviderConfig)
  | ({ kind: "cirrus" } & CirrusProviderConfig)
  | ({ kind: "codemagic" } & CodemagicProviderConfig)
  | ({ kind: "cnb" } & CnbProviderConfig);

export function buildWorkerEnv(request: ProviderDispatchRequest): Record<string, string> {
  const env: Record<string, string> = {
    UNICI_SERVER_URL: request.serverUrl,
    UNICI_ATTEMPT_ID: request.attemptId,
    UNICI_CLAIM_TOKEN: request.claimToken,
    UNICI_PROJECT_SLUG: request.projectSlug,
  };
  if (request.commitSha) {
    env.UNICI_COMMIT_SHA = request.commitSha;
  }
  if (request.gitRef) {
    env.UNICI_GIT_REF = request.gitRef;
  }
  return env;
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export async function readHttpErrorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return `HTTP ${response.status}`;
  }
  const snippet = trimmed.length > 240 ? `${trimmed.slice(0, 240)}...` : trimmed;
  return `HTTP ${response.status}: ${snippet}`;
}

export function createProviderFromConfig(
  config: ComputeProviderConfig,
  fetchImpl?: typeof fetch,
): ComputeProvider {
  switch (config.kind) {
    case "circleci":
      return createCircleCiProvider({ ...config, fetchImpl: config.fetchImpl ?? fetchImpl });
    case "cirrus":
      return createCirrusProvider({ ...config, fetchImpl: config.fetchImpl ?? fetchImpl });
    case "codemagic":
      return createCodemagicProvider({ ...config, fetchImpl: config.fetchImpl ?? fetchImpl });
    case "cnb":
      return createCnbProvider({ ...config, fetchImpl: config.fetchImpl ?? fetchImpl });
  }
}

function parseOptionalNumber(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid numeric provider metadata value: ${raw}`);
  }
  return value;
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function inferAllowedProjects(config: ProviderConfig): string[] | undefined {
  const explicit =
    config.projects.length > 0 ? config.projects : parseCsvList(config.metadata.projects);
  const normalized = [
    ...new Set(explicit.map((entry) => entry.trim().toLowerCase()).filter((e) => e.length > 0)),
  ];
  if (normalized.length > 0) {
    return normalized;
  }
  if (config.kind === "circleci") {
    const slug = config.metadata.projectSlug?.trim() ?? "";
    const lowerSlug = slug.toLowerCase();
    for (const prefix of ["gh/", "github/"]) {
      if (lowerSlug.startsWith(prefix)) {
        const inferred = slug.slice(prefix.length).trim().toLowerCase();
        return inferred.length > 0 ? [inferred] : undefined;
      }
    }
  }
  return undefined;
}

export function createProviderFromServerConfig(
  config: ProviderConfig,
  envLookup: (name: string) => string | undefined,
  fetchImpl?: typeof fetch,
): ComputeProvider {
  const token = config.tokenEnv ? envLookup(config.tokenEnv) : undefined;
  if (!token) {
    throw new Error(`Missing token for provider ${config.id} (env: ${config.tokenEnv ?? "unset"})`);
  }
  const capabilities: ProviderCapabilities = {
    systems: config.systems,
    requiredSystemFeatures: parseCsvList(config.metadata.requiredSystemFeatures),
    maxMemoryMb: parseOptionalNumber(config.metadata.maxMemoryMb, 16_384),
    maxDiskGb: parseOptionalNumber(config.metadata.maxDiskGb, 80),
    maxTimeoutSec: parseOptionalNumber(config.metadata.maxTimeoutSec, 3600),
    priority: parseOptionalNumber(config.metadata.priority, 100),
  };
  const allowedProjects = inferAllowedProjects(config);
  const common = {
    id: config.id,
    token,
    trustTier: config.trustTiers,
    capabilities,
    ...(allowedProjects !== undefined ? { allowedProjects } : {}),
    baseUrl: config.endpoint,
    fetchImpl,
  };

  switch (config.kind) {
    case "circleci": {
      const projectSlug = config.metadata.projectSlug;
      if (!projectSlug) {
        throw new Error(`CircleCI provider ${config.id} requires metadata.projectSlug`);
      }
      return createCircleCiProvider({
        ...common,
        projectSlug,
        definitionId: config.metadata.definitionId,
        defaultBranch: config.metadata.defaultBranch,
        resourceClassMacos: config.metadata.resourceClassMacos,
        resourceClassLinux: config.metadata.resourceClassLinux,
      });
    }
    case "cirrus": {
      const repositoryId = config.metadata.repositoryId;
      if (!repositoryId) {
        throw new Error(`Cirrus provider ${config.id} requires metadata.repositoryId`);
      }
      return createCirrusProvider({
        ...common,
        repositoryId,
        defaultBranch: config.metadata.defaultBranch,
        macosInstanceImage: config.metadata.macosInstanceImage,
        linuxContainerImage: config.metadata.linuxContainerImage,
      });
    }
    case "codemagic": {
      const appId = config.metadata.appId;
      const workflowId = config.metadata.workflowId;
      if (!appId || !workflowId) {
        throw new Error(
          `Codemagic provider ${config.id} requires metadata.appId and metadata.workflowId`,
        );
      }
      return createCodemagicProvider({
        ...common,
        appId,
        workflowId,
        defaultBranch: config.metadata.defaultBranch,
      });
    }
    case "cnb": {
      const projectSlug = config.metadata.projectSlug;
      if (!projectSlug) {
        throw new Error(`CNB provider ${config.id} requires metadata.projectSlug`);
      }
      return createCnbProvider({
        ...common,
        projectSlug,
        defaultBranch: config.metadata.defaultBranch,
        eventPrefix: config.metadata.eventPrefix,
        image: config.metadata.image,
      });
    }
  }
}
