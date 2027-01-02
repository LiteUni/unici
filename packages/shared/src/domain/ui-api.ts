import * as v from "valibot";
import { flakeLockDiffSchema, type FlakeLockDiff } from "./hydra.ts";
import {
  attemptSchema,
  attemptStatusSchema,
  buildOutputSchema,
  buildSchema,
  buildStatusSchema,
  evalBindingSchema,
  evaluationSchema,
  failureKindSchema,
  forgeKindSchema,
  jobsetSchema,
  logStreamSchema,
  projectSchema,
  resourceLedgerEntrySchema,
  trustTierSchema,
} from "./models.ts";
import { spindleWorkflowStatusSchema } from "./spindle.ts";

export { flakeLockDiffSchema as uiFlakeLockDiffSchema };
export type UiFlakeLockDiff = FlakeLockDiff;

export const uiInstanceInfoSchema = v.object({
  name: v.string(),
  spindleEnabled: v.boolean(),
  spindleDid: v.nullable(v.string()),
  publicBaseUrl: v.string(),
});
export type UiInstanceInfo = v.InferOutput<typeof uiInstanceInfoSchema>;

export const uiEvalBuildCountsSchema = v.object({
  total: v.number(),
  cached: v.number(),
  succeeded: v.number(),
  failed: v.number(),
  running: v.number(),
  queued: v.number(),
  blocked: v.number(),
});
export type UiEvalBuildCounts = v.InferOutput<typeof uiEvalBuildCountsSchema>;

export const uiEvaluationSummarySchema = v.object({
  evaluation: evaluationSchema,
  projectSlug: v.string(),
  jobsetName: v.string(),
  buildCounts: uiEvalBuildCountsSchema,
});
export type UiEvaluationSummary = v.InferOutput<typeof uiEvaluationSummarySchema>;

export const uiProjectSummarySchema = v.object({
  project: projectSchema,
  jobsetCount: v.number(),
  latestEvaluation: v.nullable(uiEvaluationSummarySchema),
});
export type UiProjectSummary = v.InferOutput<typeof uiProjectSummarySchema>;

export const uiJobsetCountsSchema = v.object({
  evalCount: v.number(),
  scheduledCount: v.number(),
  succeededCount: v.number(),
  failedCount: v.number(),
  lastCheckedAtMs: v.nullable(v.number()),
});
export type UiJobsetCounts = v.InferOutput<typeof uiJobsetCountsSchema>;

export const uiJobsetSummarySchema = v.object({
  jobset: jobsetSchema,
  counts: uiJobsetCountsSchema,
  latestEvaluation: v.nullable(uiEvaluationSummarySchema),
});
export type UiJobsetSummary = v.InferOutput<typeof uiJobsetSummarySchema>;

export const uiActiveAttemptSchema = v.object({
  attempt: attemptSchema,
  attrPath: v.string(),
  system: v.string(),
  projectSlug: v.string(),
  jobsetName: v.string(),
});
export type UiActiveAttempt = v.InferOutput<typeof uiActiveAttemptSchema>;

export const uiOverviewCountsSchema = v.object({
  projects: v.number(),
  jobsets: v.number(),
  runningEvaluations: v.number(),
  activeAttempts: v.number(),
  providers: v.number(),
  caches: v.number(),
});
export type UiOverviewCounts = v.InferOutput<typeof uiOverviewCountsSchema>;

export const uiOverviewResponseSchema = v.object({
  instance: uiInstanceInfoSchema,
  counts: uiOverviewCountsSchema,
  projects: v.array(uiProjectSummarySchema),
  recentEvaluations: v.array(uiEvaluationSummarySchema),
  activeAttempts: v.array(uiActiveAttemptSchema),
});
export type UiOverviewResponse = v.InferOutput<typeof uiOverviewResponseSchema>;

export const uiProjectsResponseSchema = v.object({
  projects: v.array(uiProjectSummarySchema),
});
export type UiProjectsResponse = v.InferOutput<typeof uiProjectsResponseSchema>;

export const uiProjectDetailResponseSchema = v.object({
  project: projectSchema,
  jobsets: v.array(uiJobsetSummarySchema),
  recentEvaluations: v.array(uiEvaluationSummarySchema),
  resourceLedger: v.array(resourceLedgerEntrySchema),
});
export type UiProjectDetailResponse = v.InferOutput<typeof uiProjectDetailResponseSchema>;

export const uiJobsetMatrixCellSchema = v.object({
  buildId: v.string(),
  status: buildStatusSchema,
  isCached: v.boolean(),
  hydraId: v.nullable(v.number()),
});
export type UiJobsetMatrixCell = v.InferOutput<typeof uiJobsetMatrixCellSchema>;

export const uiJobsetMatrixRowSchema = v.object({
  attrPath: v.string(),
  system: v.string(),
  cellsByEvalId: v.record(v.string(), uiJobsetMatrixCellSchema),
});
export type UiJobsetMatrixRow = v.InferOutput<typeof uiJobsetMatrixRowSchema>;

export const uiJobsetMatrixSchema = v.object({
  evaluations: v.array(evaluationSchema),
  rows: v.array(uiJobsetMatrixRowSchema),
  availableSystems: v.array(v.string()),
  totalMatchedRows: v.number(),
  totalUnfilteredRows: v.number(),
  truncated: v.boolean(),
  evalLimit: v.number(),
  rowLimit: v.number(),
});
export type UiJobsetMatrix = v.InferOutput<typeof uiJobsetMatrixSchema>;

export const uiJobsetDetailResponseSchema = v.object({
  project: projectSchema,
  jobset: jobsetSchema,
  counts: uiJobsetCountsSchema,
  matrix: uiJobsetMatrixSchema,
  recentEvaluations: v.array(uiEvaluationSummarySchema),
});
export type UiJobsetDetailResponse = v.InferOutput<typeof uiJobsetDetailResponseSchema>;

export const uiJobsetEvalsResponseSchema = v.object({
  project: projectSchema,
  jobset: jobsetSchema,
  evaluations: v.array(uiEvaluationSummarySchema),
  nextCursor: v.nullable(v.string()),
});
export type UiJobsetEvalsResponse = v.InferOutput<typeof uiJobsetEvalsResponseSchema>;

export const uiEvalDiffEntrySchema = v.object({
  build: buildSchema,
  previousStatus: v.nullable(buildStatusSchema),
});
export type UiEvalDiffEntry = v.InferOutput<typeof uiEvalDiffEntrySchema>;

export const uiEvaluationDiffSchema = v.object({
  newlyFailing: v.array(uiEvalDiffEntrySchema),
  newlySucceeding: v.array(uiEvalDiffEntrySchema),
  stillFailing: v.array(uiEvalDiffEntrySchema),
  cached: v.array(buildSchema),
  succeeded: v.array(buildSchema),
  running: v.array(buildSchema),
  queued: v.array(buildSchema),
  blocked: v.array(buildSchema),
  added: v.array(buildSchema),
  removed: v.array(buildSchema),
});
export type UiEvaluationDiff = v.InferOutput<typeof uiEvaluationDiffSchema>;

export const uiWorkflowBuildOutputSchema = v.object({
  name: v.string(),
  outPath: v.string(),
});
export type UiWorkflowBuildOutput = v.InferOutput<typeof uiWorkflowBuildOutputSchema>;

export const uiWorkflowBuildAttemptSchema = v.object({
  id: v.string(),
  attemptNo: v.number(),
  providerId: v.nullable(v.string()),
  runnerName: v.nullable(v.string()),
  status: attemptStatusSchema,
  failureKind: v.nullable(failureKindSchema),
  failureMessage: v.nullable(v.string()),
  exitCode: v.nullable(v.number()),
  startedAt: v.number(),
  finishedAt: v.nullable(v.number()),
});
export type UiWorkflowBuildAttempt = v.InferOutput<typeof uiWorkflowBuildAttemptSchema>;

export const uiWorkflowStepSchema = v.object({
  step: v.number(),
  buildId: v.string(),
  attrPath: v.string(),
  system: v.string(),
  status: buildStatusSchema,
  isCached: v.boolean(),
  createdAt: v.number(),
  finishedAt: v.nullable(v.number()),
  error: v.nullable(v.string()),
  outputs: v.array(uiWorkflowBuildOutputSchema),
  attempts: v.array(uiWorkflowBuildAttemptSchema),
});
export type UiWorkflowStep = v.InferOutput<typeof uiWorkflowStepSchema>;

export const uiWorkflowGroupSchema = v.object({
  id: v.string(),
  status: spindleWorkflowStatusSchema,
  collapsed: v.boolean(),
  startedAt: v.nullable(v.string()),
  finishedAt: v.nullable(v.string()),
  error: v.nullable(v.string()),
  steps: v.array(uiWorkflowStepSchema),
});
export type UiWorkflowGroup = v.InferOutput<typeof uiWorkflowGroupSchema>;

export const uiEvaluationDetailResponseSchema = v.object({
  project: projectSchema,
  jobset: jobsetSchema,
  evaluation: evaluationSchema,
  previousEvaluationId: v.nullable(v.string()),
  bindings: v.array(evalBindingSchema),
  buildCounts: uiEvalBuildCountsSchema,
  diff: uiEvaluationDiffSchema,
  flakeLockDiff: v.nullable(flakeLockDiffSchema),
  workflows: v.array(uiWorkflowGroupSchema),
  builds: v.array(buildSchema),
});
export type UiEvaluationDetailResponse = v.InferOutput<typeof uiEvaluationDetailResponseSchema>;

export const uiLogChunkSchema = v.object({
  id: v.number(),
  attemptId: v.nullable(v.string()),
  stream: logStreamSchema,
  text: v.string(),
  byteLength: v.number(),
  createdAt: v.number(),
});
export type UiLogChunk = v.InferOutput<typeof uiLogChunkSchema>;

export const uiBuildLogsSummarySchema = v.object({
  chunks: v.array(uiLogChunkSchema),
  totalBytes: v.number(),
  truncated: v.boolean(),
  nextChunkId: v.number(),
  isTerminal: v.boolean(),
});
export type UiBuildLogsSummary = v.InferOutput<typeof uiBuildLogsSummarySchema>;

export const uiBuildDetailResponseSchema = v.object({
  project: projectSchema,
  jobset: jobsetSchema,
  evaluation: evaluationSchema,
  build: buildSchema,
  attempts: v.array(attemptSchema),
  reproCommand: v.nullable(v.string()),
  shieldUrl: v.string(),
  rawLogUrl: v.string(),
  logs: uiBuildLogsSummarySchema,
});
export type UiBuildDetailResponse = v.InferOutput<typeof uiBuildDetailResponseSchema>;

export const uiBuildLogsResponseSchema = v.object({
  buildId: v.string(),
  status: buildStatusSchema,
  isTerminal: v.boolean(),
  totalBytes: v.number(),
  nextChunkId: v.number(),
  chunks: v.array(uiLogChunkSchema),
});
export type UiBuildLogsResponse = v.InferOutput<typeof uiBuildLogsResponseSchema>;

export const uiJobHistoryItemSchema = v.object({
  build: buildSchema,
  evaluation: evaluationSchema,
  attempts: v.array(attemptSchema),
});
export type UiJobHistoryItem = v.InferOutput<typeof uiJobHistoryItemSchema>;

export const uiJobHistoryResponseSchema = v.object({
  project: projectSchema,
  jobset: jobsetSchema,
  attrPath: v.string(),
  selectedSystem: v.nullable(v.string()),
  availableSystems: v.array(v.string()),
  reproCommand: v.nullable(v.string()),
  shieldUrl: v.string(),
  latestBuild: v.nullable(uiJobHistoryItemSchema),
  latestFinishedBuild: v.nullable(uiJobHistoryItemSchema),
  latestOutputs: v.array(buildOutputSchema),
  history: v.array(uiJobHistoryItemSchema),
});
export type UiJobHistoryResponse = v.InferOutput<typeof uiJobHistoryResponseSchema>;

export const uiPipelineItemSchema = v.object({
  evaluation: evaluationSchema,
  projectSlug: v.string(),
  jobsetName: v.string(),
  forge: forgeKindSchema,
  buildCounts: uiEvalBuildCountsSchema,
  workflowCount: v.number(),
  wsPath: v.string(),
});
export type UiPipelineItem = v.InferOutput<typeof uiPipelineItemSchema>;

export const uiPipelinesResponseSchema = v.object({
  pipelines: v.array(uiPipelineItemSchema),
  nextCursor: v.nullable(v.string()),
});
export type UiPipelinesResponse = v.InferOutput<typeof uiPipelinesResponseSchema>;

export const uiProviderCooldownSchema = v.object({
  reason: v.nullable(v.string()),
  cooldownUntil: v.number(),
  updatedAt: v.number(),
});
export type UiProviderCooldown = v.InferOutput<typeof uiProviderCooldownSchema>;

// Sanitized provider metadata only; tokens and URL secrets must never appear here
export const uiProviderStatusSchema = v.object({
  id: v.string(),
  kind: v.picklist(["circleci", "codemagic", "cnb"]),
  enabled: v.boolean(),
  configured: v.boolean(),
  trustTiers: v.array(trustTierSchema),
  systems: v.array(v.string()),
  allowedProjects: v.array(v.string()),
  maxMemoryMb: v.number(),
  maxDiskGb: v.number(),
  maxTimeoutSec: v.number(),
  priority: v.number(),
  endpointOrigin: v.nullable(v.string()),
  cooldown: v.nullable(uiProviderCooldownSchema),
});
export type UiProviderStatus = v.InferOutput<typeof uiProviderStatusSchema>;

// Sanitized cache metadata only; signing keys, tokens, and URL credentials must never appear here
export const uiCacheStatusSchema = v.object({
  id: v.string(),
  kind: v.picklist(["firn", "attic", "nix_http"]),
  priority: v.number(),
  origin: v.string(),
  hasPublicKey: v.boolean(),
  mainCache: v.nullable(v.string()),
  prStagingCache: v.nullable(v.string()),
  allowPrStagingWrite: v.boolean(),
  writeConfigured: v.boolean(),
});
export type UiCacheStatus = v.InferOutput<typeof uiCacheStatusSchema>;

export const uiEscalatedJobSchema = v.object({
  projectId: v.string(),
  projectSlug: v.string(),
  attrPath: v.string(),
  system: v.string(),
  minMemoryMb: v.number(),
  minDiskGb: v.number(),
  minTimeoutSec: v.number(),
  lastFailureKind: v.nullable(failureKindSchema),
  escalationCount: v.number(),
  updatedAt: v.number(),
});
export type UiEscalatedJob = v.InferOutput<typeof uiEscalatedJobSchema>;

export const uiInfrastructureResponseSchema = v.object({
  activeAttempts: v.array(uiActiveAttemptSchema),
  providers: v.array(uiProviderStatusSchema),
  caches: v.array(uiCacheStatusSchema),
  resourceLedger: v.array(uiEscalatedJobSchema),
});
export type UiInfrastructureResponse = v.InferOutput<typeof uiInfrastructureResponseSchema>;
