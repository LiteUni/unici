import * as v from "valibot";
import {
  buildStatusSchema,
  failureKindSchema,
  logStreamSchema,
  trustTierSchema,
} from "./models.ts";

export const ingestPlanOutputSchema = v.object({
  name: v.pipe(v.string(), v.minLength(1)),
  outPath: v.pipe(v.string(), v.minLength(1)),
  narHash: v.optional(v.nullable(v.string())),
  narSize: v.optional(v.nullable(v.number())),
});

export const ingestPlanBuildSchema = v.object({
  attrPath: v.pipe(v.string(), v.minLength(1)),
  system: v.pipe(v.string(), v.minLength(1)),
  drvPath: v.pipe(v.string(), v.minLength(1)),
  nixName: v.pipe(v.string(), v.minLength(1)),
  isCached: v.optional(v.boolean(), false),
  priority: v.optional(v.number(), 100),
  dependsOnDrvPaths: v.optional(v.array(v.string()), []),
  outputs: v.array(ingestPlanOutputSchema),
});

export const ingestBindingInputSchema = v.variant("platform", [
  v.object({
    platform: v.literal("github"),
    repoFullName: v.optional(v.nullable(v.string())),
    installationId: v.optional(v.nullable(v.string())),
    checkSuiteId: v.optional(v.nullable(v.string())),
    workflowRunId: v.optional(v.nullable(v.string())),
    prNumber: v.optional(v.nullable(v.pipe(v.number(), v.integer()))),
    externalRef: v.optional(v.nullable(v.string())),
  }),
  v.object({
    platform: v.literal("tangled"),
    repoDid: v.optional(v.nullable(v.string())),
    repoName: v.optional(v.nullable(v.string())),
    pipelineId: v.optional(v.nullable(v.string())),
    pullRkey: v.optional(v.nullable(v.string())),
    externalRef: v.optional(v.nullable(v.string())),
  }),
]);

export const ingestPlanRequestSchema = v.object({
  projectSlug: v.pipe(v.string(), v.minLength(1)),
  jobsetName: v.pipe(v.string(), v.minLength(1)),
  commitSha: v.pipe(v.string(), v.minLength(1)),
  gitRef: v.optional(v.nullable(v.string())),
  flakeRef: v.optional(v.nullable(v.string())),
  flakeLock: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(524_288)))),
  defaultBranch: v.optional(v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(255)))),
  trustTier: v.optional(trustTierSchema, "trusted_only"),
  retry: v.optional(v.boolean(), false),
  binding: v.optional(ingestBindingInputSchema),
  builds: v.array(ingestPlanBuildSchema),
});
export type IngestPlanRequest = v.InferOutput<typeof ingestPlanRequestSchema>;

export const ingestEventItemSchema = v.object({
  buildId: v.optional(v.string()),
  drvPath: v.optional(v.string()),
  attemptId: v.optional(v.string()),
  status: v.optional(buildStatusSchema),
  stream: v.optional(logStreamSchema, "stdout"),
  chunk: v.optional(v.pipe(v.string(), v.maxLength(256 * 1024))),
  timestamp: v.optional(v.number()),
  failureKind: v.optional(v.nullable(failureKindSchema)),
  failureMessage: v.optional(v.nullable(v.string())),
  exitCode: v.optional(v.nullable(v.number())),
});

export const ingestEventsRequestSchema = v.object({
  evaluationId: v.pipe(v.string(), v.minLength(1)),
  events: v.pipe(v.array(ingestEventItemSchema), v.maxLength(100)),
});
export type IngestEventsRequest = v.InferOutput<typeof ingestEventsRequestSchema>;

export const ingestCompleteRequestSchema = v.object({
  evaluationId: v.pipe(v.string(), v.minLength(1)),
  status: v.picklist(["succeeded", "failed", "cancelled"]),
  evalError: v.optional(v.nullable(v.string())),
  finishedAt: v.optional(v.number()),
});
export type IngestCompleteRequest = v.InferOutput<typeof ingestCompleteRequestSchema>;

export const claimAttemptRequestSchema = v.object({
  token: v.pipe(v.string(), v.minLength(1)),
  runnerName: v.optional(v.string()),
  providerId: v.optional(v.string()),
  externalRunId: v.optional(v.string()),
});
export type ClaimAttemptRequest = v.InferOutput<typeof claimAttemptRequestSchema>;

export const cacheWriteCredentialsSchema = v.object({
  cacheId: v.pipe(v.string(), v.minLength(1)),
  kind: v.picklist(["firn", "attic"]),
  endpoint: v.pipe(v.string(), v.url()),
  cacheName: v.pipe(v.string(), v.minLength(1)),
  token: v.pipe(v.string(), v.minLength(1)),
  expiresAtSec: v.nullable(v.number()),
  scope: v.picklist(["main", "pr_staging"]),
});
export type CacheWriteCredentials = v.InferOutput<typeof cacheWriteCredentialsSchema>;

export const claimAttemptResponseSchema = v.object({
  attemptId: v.pipe(v.string(), v.minLength(1)),
  buildId: v.pipe(v.string(), v.minLength(1)),
  evaluationId: v.pipe(v.string(), v.minLength(1)),
  projectSlug: v.pipe(v.string(), v.minLength(1)),
  attrPath: v.pipe(v.string(), v.minLength(1)),
  system: v.pipe(v.string(), v.minLength(1)),
  drvPath: v.pipe(v.string(), v.minLength(1)),
  trustTier: trustTierSchema,
  memoryMbHint: v.nullable(v.number()),
  diskGbHint: v.nullable(v.number()),
  timeoutSecHint: v.number(),
  substituters: v.array(v.string()),
  extraTrustedPublicKeys: v.optional(v.array(v.string())),
  heartbeatIntervalSec: v.number(),
  writeCredentials: v.optional(v.array(cacheWriteCredentialsSchema)),
  commitSha: v.optional(v.string()),
  gitRef: v.optional(v.nullable(v.string())),
  flakeRef: v.optional(v.nullable(v.string())),
  repoUrl: v.optional(v.string()),
});
export type ClaimAttemptResponse = v.InferOutput<typeof claimAttemptResponseSchema>;

export const attemptExpandPlanRequestSchema = v.object({
  token: v.pipe(v.string(), v.minLength(1)),
  flakeLock: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(524_288)))),
  builds: v.array(ingestPlanBuildSchema),
});
export type AttemptExpandPlanRequest = v.InferOutput<typeof attemptExpandPlanRequestSchema>;

export const attemptEventsRequestSchema = v.object({
  token: v.pipe(v.string(), v.minLength(1)),
  events: v.pipe(v.array(ingestEventItemSchema), v.maxLength(100)),
});
export type AttemptEventsRequest = v.InferOutput<typeof attemptEventsRequestSchema>;

export const attemptHeartbeatRequestSchema = v.object({
  token: v.pipe(v.string(), v.minLength(1)),
  timestamp: v.optional(v.number()),
  logChunk: v.optional(v.pipe(v.string(), v.maxLength(256 * 1024))),
  stream: v.optional(logStreamSchema, "stdout"),
  memoryMbUsed: v.optional(v.number()),
  diskGbUsed: v.optional(v.number()),
});
export type AttemptHeartbeatRequest = v.InferOutput<typeof attemptHeartbeatRequestSchema>;

export const attemptCompleteRequestSchema = v.object({
  token: v.pipe(v.string(), v.minLength(1)),
  status: v.picklist(["succeeded", "build_error", "infra_error", "cancelled"]),
  failureKind: v.optional(v.nullable(failureKindSchema)),
  failureMessage: v.optional(v.nullable(v.string())),
  exitCode: v.optional(v.nullable(v.number())),
  outputs: v.optional(v.array(ingestPlanOutputSchema)),
  logChunk: v.optional(v.pipe(v.string(), v.maxLength(1024 * 1024))),
  finishedAt: v.optional(v.number()),
});
export type AttemptCompleteRequest = v.InferOutput<typeof attemptCompleteRequestSchema>;
