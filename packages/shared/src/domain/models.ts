import * as v from "valibot";

export const forgeKindSchema = v.picklist(["github", "tangled", "other"]);
export type ForgeKind = v.InferOutput<typeof forgeKindSchema>;

export const visibilitySchema = v.picklist(["public", "private"]);
export type Visibility = v.InferOutput<typeof visibilitySchema>;

export const evaluationStatusSchema = v.picklist([
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type EvaluationStatus = v.InferOutput<typeof evaluationStatusSchema>;

export const buildStatusSchema = v.picklist([
  "cached",
  "blocked",
  "queued",
  "running",
  "succeeded",
  "failed_build",
  "dependency_failed",
  "aborted_infra",
  "cancelled",
]);
export type BuildStatus = v.InferOutput<typeof buildStatusSchema>;

export const attemptStatusSchema = v.picklist([
  "dispatched",
  "running",
  "succeeded",
  "build_error",
  "infra_error",
  "cancelled",
]);
export type AttemptStatus = v.InferOutput<typeof attemptStatusSchema>;

export const failureKindSchema = v.picklist([
  "runner_not_acquired",
  "execution_timeout",
  "runner_lost",
  "oom",
  "enospc",
  "substituter_error",
  "drv_failed",
  "dispatch_error",
]);
export type FailureKind = v.InferOutput<typeof failureKindSchema>;

export const trustTierSchema = v.picklist(["trusted_only", "ephemeral_sandboxed"]);
export type TrustTier = v.InferOutput<typeof trustTierSchema>;

export const logStreamSchema = v.picklist(["stdout", "stderr", "system"]);
export type LogStream = v.InferOutput<typeof logStreamSchema>;

export const terminalBuildStatuses: readonly BuildStatus[] = [
  "cached",
  "succeeded",
  "failed_build",
  "dependency_failed",
  "aborted_infra",
  "cancelled",
];

export const projectSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  slug: v.pipe(v.string(), v.minLength(1)),
  displayName: v.string(),
  description: v.string(),
  forge: forgeKindSchema,
  repoUrl: v.string(),
  defaultBranch: v.pipe(v.string(), v.minLength(1)),
  visibility: visibilitySchema,
  enabled: v.boolean(),
  knotDid: v.optional(v.nullable(v.string())),
  repoDid: v.optional(v.nullable(v.string())),
  defaultBranchConfirmed: v.optional(v.boolean()),
  createdAt: v.number(),
  updatedAt: v.number(),
});
export type Project = v.InferOutput<typeof projectSchema>;

export const jobsetSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  projectId: v.pipe(v.string(), v.minLength(1)),
  name: v.pipe(v.string(), v.minLength(1)),
  description: v.string(),
  branch: v.nullable(v.string()),
  flakeRef: v.nullable(v.string()),
  enabled: v.boolean(),
  hidden: v.boolean(),
  checkIntervalSec: v.number(),
  schedulingShares: v.number(),
  keepNr: v.number(),
  createdAt: v.number(),
  updatedAt: v.number(),
});
export type Jobset = v.InferOutput<typeof jobsetSchema>;

export const evaluationSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  projectId: v.pipe(v.string(), v.minLength(1)),
  jobsetId: v.pipe(v.string(), v.minLength(1)),
  commitSha: v.pipe(v.string(), v.minLength(1)),
  runSeq: v.pipe(v.number(), v.integer(), v.minValue(1)),
  gitRef: v.nullable(v.string()),
  flakeRef: v.nullable(v.string()),
  flakeLock: v.optional(v.nullable(v.string())),
  hydraId: v.optional(v.nullable(v.pipe(v.number(), v.integer()))),
  status: evaluationStatusSchema,
  trustTier: trustTierSchema,
  evalError: v.nullable(v.string()),
  startedAt: v.number(),
  finishedAt: v.nullable(v.number()),
  createdAt: v.number(),
});
export type Evaluation = v.InferOutput<typeof evaluationSchema>;

export const githubEvalBindingSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  evaluationId: v.pipe(v.string(), v.minLength(1)),
  platform: v.literal("github"),
  repoFullName: v.nullable(v.string()),
  installationId: v.nullable(v.string()),
  checkSuiteId: v.nullable(v.string()),
  workflowRunId: v.nullable(v.string()),
  prNumber: v.nullable(v.pipe(v.number(), v.integer())),
  externalRef: v.nullable(v.string()),
  createdAt: v.number(),
});

export const tangledEvalBindingSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  evaluationId: v.pipe(v.string(), v.minLength(1)),
  platform: v.literal("tangled"),
  repoDid: v.nullable(v.string()),
  repoName: v.nullable(v.string()),
  pipelineId: v.nullable(v.string()),
  pullRkey: v.nullable(v.string()),
  externalRef: v.nullable(v.string()),
  createdAt: v.number(),
});

export const evalBindingSchema = v.variant("platform", [
  githubEvalBindingSchema,
  tangledEvalBindingSchema,
]);
export type EvalBinding = v.InferOutput<typeof evalBindingSchema>;

export const buildOutputSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  buildId: v.pipe(v.string(), v.minLength(1)),
  name: v.pipe(v.string(), v.minLength(1)),
  outPath: v.pipe(v.string(), v.minLength(1)),
  narHash: v.nullable(v.string()),
  narSize: v.nullable(v.number()),
});
export type BuildOutput = v.InferOutput<typeof buildOutputSchema>;

export const buildSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  evaluationId: v.pipe(v.string(), v.minLength(1)),
  projectId: v.pipe(v.string(), v.minLength(1)),
  jobsetId: v.pipe(v.string(), v.minLength(1)),
  attrPath: v.pipe(v.string(), v.minLength(1)),
  system: v.pipe(v.string(), v.minLength(1)),
  drvPath: v.pipe(v.string(), v.minLength(1)),
  nixName: v.pipe(v.string(), v.minLength(1)),
  hydraId: v.optional(v.nullable(v.pipe(v.number(), v.integer()))),
  status: buildStatusSchema,
  trustTier: trustTierSchema,
  priority: v.number(),
  isCached: v.boolean(),
  dependsOnDrvPaths: v.array(v.string()),
  currentAttemptId: v.nullable(v.string()),
  outputs: v.array(buildOutputSchema),
  createdAt: v.number(),
  updatedAt: v.number(),
  finishedAt: v.nullable(v.number()),
});
export type Build = v.InferOutput<typeof buildSchema>;

export const attemptSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  buildId: v.pipe(v.string(), v.minLength(1)),
  attemptNo: v.pipe(v.number(), v.integer(), v.minValue(1)),
  providerId: v.nullable(v.string()),
  runnerName: v.nullable(v.string()),
  externalRunId: v.nullable(v.string()),
  status: attemptStatusSchema,
  failureKind: v.nullable(failureKindSchema),
  failureMessage: v.nullable(v.string()),
  exitCode: v.nullable(v.number()),
  memoryMbHint: v.nullable(v.number()),
  diskGbHint: v.nullable(v.number()),
  startedAt: v.number(),
  lastHeartbeatAt: v.nullable(v.number()),
  finishedAt: v.nullable(v.number()),
  createdAt: v.number(),
});
export type Attempt = v.InferOutput<typeof attemptSchema>;

export const resourceLedgerEntrySchema = v.object({
  projectId: v.pipe(v.string(), v.minLength(1)),
  attrPath: v.pipe(v.string(), v.minLength(1)),
  system: v.pipe(v.string(), v.minLength(1)),
  minMemoryMb: v.number(),
  minDiskGb: v.number(),
  minTimeoutSec: v.number(),
  lastFailureKind: v.nullable(failureKindSchema),
  escalationCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  updatedAt: v.number(),
});
export type ResourceLedgerEntry = v.InferOutput<typeof resourceLedgerEntrySchema>;
