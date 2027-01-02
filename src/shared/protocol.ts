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
  stream: v.optional(v.picklist(["stdout", "stderr", "system"]), "stdout"),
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
  stream: v.optional(v.picklist(["stdout", "stderr", "system"]), "stdout"),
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

export const hydraProjectSchema = v.object({
  name: v.string(),
  displayname: v.string(),
  description: v.string(),
  enabled: v.boolean(),
  hidden: v.boolean(),
  owner: v.string(),
  homepage: v.optional(v.string()),
  jobsets: v.array(v.string()),
});
export type HydraProject = v.InferOutput<typeof hydraProjectSchema>;

export const hydraJobsetSchema = v.object({
  name: v.string(),
  project: v.string(),
  description: v.string(),
  enabled: v.number(),
  hidden: v.boolean(),
  nixexprinput: v.string(),
  nixexprpath: v.string(),
  checkinterval: v.number(),
  schedulingshares: v.number(),
  keepnr: v.number(),
  type: v.number(),
  flake: v.optional(v.string()),
  nrevals: v.optional(v.number()),
  nrscheduled: v.optional(v.number()),
  nrsucceeded: v.optional(v.number()),
  nrfailed: v.optional(v.number()),
  lastcheckedtime: v.optional(v.number()),
});
export type HydraJobset = v.InferOutput<typeof hydraJobsetSchema>;

export const hydraEvalInputSchema = v.object({
  type: v.optional(v.string()),
  uri: v.optional(v.string()),
  revision: v.optional(v.string()),
  value: v.optional(v.string()),
});

export const hydraEvalSchema = v.object({
  id: v.number(),
  jobsetevalinputs: v.record(v.string(), hydraEvalInputSchema),
  builds: v.array(v.number()),
  hasnewbuilds: v.number(),
  timestamp: v.number(),
  flake: v.optional(v.string()),
  checkouttime: v.optional(v.number()),
  evaltime: v.optional(v.number()),
});
export type HydraEval = v.InferOutput<typeof hydraEvalSchema>;

export const hydraEvalListSchema = v.object({
  evals: v.array(hydraEvalSchema),
  first: v.optional(v.string()),
  next: v.optional(v.string()),
  last: v.optional(v.string()),
});
export type HydraEvalList = v.InferOutput<typeof hydraEvalListSchema>;

export const hydraBuildOutputSchema = v.object({
  path: v.string(),
  name: v.optional(v.string()),
});
export type HydraBuildOutput = v.InferOutput<typeof hydraBuildOutputSchema>;

export const hydraBuildSchema = v.object({
  id: v.number(),
  project: v.string(),
  jobset: v.string(),
  jobsetevals: v.array(v.number()),
  job: v.string(),
  system: v.string(),
  nixname: v.string(),
  drvpath: v.string(),
  finished: v.number(),
  buildstatus: v.number(),
  timestamp: v.number(),
  starttime: v.optional(v.number()),
  stoptime: v.optional(v.number()),
  priority: v.optional(v.number()),
  iscachedbuild: v.optional(v.number()),
  buildoutputs: v.record(v.string(), hydraBuildOutputSchema),
  buildmetrics: v.optional(v.record(v.string(), v.unknown())),
  buildproducts: v.optional(v.record(v.string(), v.unknown())),
});
export type HydraBuild = v.InferOutput<typeof hydraBuildSchema>;

export const spindleRepoRefSchema = v.object({
  did: v.pipe(v.string(), v.minLength(1)),
  name: v.pipe(v.string(), v.minLength(1)),
  knot: v.optional(v.string()),
});

export const spindleNotifyEventTypeSchema = v.picklist([
  "org.tangled.ci.trigger.manual",
  "org.tangled.event.push",
  "org.tangled.event.pullRequest",
]);

export const spindleNotifyEventSchema = v.union([
  v.object({
    repo: v.pipe(v.string(), v.minLength(1)),
    event: v.looseObject({
      $type: spindleNotifyEventTypeSchema,
    }),
  }),
  v.object({
    kind: v.picklist(["push", "pull_request", "tag", "manual", "workflow_dispatch"]),
    did: v.pipe(v.string(), v.minLength(1)),
    rkey: v.optional(v.string()),
    repo: v.optional(spindleRepoRefSchema),
    ref: v.optional(v.string()),
    rev: v.optional(v.string()),
    pullRkey: v.optional(v.string()),
    payload: v.optional(v.record(v.string(), v.unknown())),
  }),
]);
export type SpindleNotifyEvent = v.InferOutput<typeof spindleNotifyEventSchema>;

export const spindleDeclareRepoSchema = v.union([
  v.object({
    repo: v.pipe(v.string(), v.minLength(1)),
  }),
  v.object({
    did: v.pipe(v.string(), v.minLength(1)),
    name: v.pipe(v.string(), v.minLength(1)),
    knot: v.pipe(v.string(), v.minLength(1)),
    rkey: v.optional(v.string()),
    defaultBranch: v.optional(v.string()),
    secret: v.optional(v.string()),
  }),
]);
export type SpindleDeclareRepo = v.InferOutput<typeof spindleDeclareRepoSchema>;

export const spindleTriggerPipelineSchema = v.object({
  repo: spindleRepoRefSchema,
  workflow: v.pipe(v.string(), v.minLength(1)),
  ref: v.optional(v.string()),
  rev: v.optional(v.string()),
  pullRkey: v.optional(v.string()),
  inputs: v.optional(v.record(v.string(), v.unknown())),
});
export type SpindleTriggerPipeline = v.InferOutput<typeof spindleTriggerPipelineSchema>;

export const spindlePipelineSummarySchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  repo: spindleRepoRefSchema,
  workflow: v.string(),
  ref: v.nullable(v.string()),
  rev: v.string(),
  status: evaluationStatusSchema,
  createdAt: v.number(),
  startedAt: v.nullable(v.number()),
  finishedAt: v.nullable(v.number()),
});
export type SpindlePipelineSummary = v.InferOutput<typeof spindlePipelineSummarySchema>;

export const spindleRetryPipelineSchema = v.union([
  v.object({
    repo: v.pipe(v.string(), v.minLength(1)),
    pipeline: v.pipe(v.string(), v.minLength(1)),
    workflows: v.optional(v.array(v.pipe(v.string(), v.minLength(1)))),
  }),
  v.object({
    pipelineId: v.pipe(v.string(), v.minLength(1)),
    jobId: v.optional(v.string()),
  }),
]);
export type SpindleRetryPipeline = v.InferOutput<typeof spindleRetryPipelineSchema>;

export const spindleCancelPipelineSchema = v.union([
  v.object({
    repo: v.pipe(v.string(), v.minLength(1)),
    pipeline: v.pipe(v.string(), v.minLength(1)),
    reason: v.optional(v.string()),
  }),
  v.object({
    pipelineId: v.pipe(v.string(), v.minLength(1)),
    reason: v.optional(v.string()),
  }),
]);
export type SpindleCancelPipeline = v.InferOutput<typeof spindleCancelPipelineSchema>;

export const spindleApprovePipelineSchema = v.union([
  v.object({
    repo: v.pipe(v.string(), v.minLength(1)),
    pipeline: v.pipe(v.string(), v.minLength(1)),
    approved: v.optional(v.boolean()),
    comment: v.optional(v.string()),
  }),
  v.object({
    pipelineId: v.pipe(v.string(), v.minLength(1)),
    approved: v.boolean(),
    comment: v.optional(v.string()),
  }),
]);
export type SpindleApprovePipeline = v.InferOutput<typeof spindleApprovePipelineSchema>;

export const spindleAddSecretSchema = v.object({
  repo: v.pipe(v.string(), v.minLength(1)),
  key: v.pipe(v.string(), v.minLength(1), v.maxLength(50)),
  value: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
});
export type SpindleAddSecret = v.InferOutput<typeof spindleAddSecretSchema>;

export const spindleRemoveSecretSchema = v.object({
  repo: v.pipe(v.string(), v.minLength(1)),
  key: v.pipe(v.string(), v.minLength(1), v.maxLength(50)),
});
export type SpindleRemoveSecret = v.InferOutput<typeof spindleRemoveSecretSchema>;

export const spindleLogControlFrameSchema = v.object({
  type: v.literal("control"),
  state: v.picklist(["open", "backfill", "live", "eof", "error"]),
  cursor: v.optional(v.number()),
  message: v.optional(v.string()),
  workflow: v.optional(v.string()),
  step: v.optional(v.number()),
  kind: v.optional(v.picklist(["user", "system"])),
  command: v.optional(v.string()),
  outcome: v.optional(v.picklist(["success", "failed", "failure", "cancelled"])),
});

export const spindleLogDataFrameSchema = v.object({
  type: v.literal("data"),
  cursor: v.number(),
  stream: v.optional(v.picklist(["stdout", "stderr", "system"]), "stdout"),
  chunk: v.string(),
  timestamp: v.optional(v.number()),
  workflow: v.optional(v.string()),
  step: v.optional(v.number()),
});

export const spindleLogFrameSchema = v.variant("type", [
  spindleLogControlFrameSchema,
  spindleLogDataFrameSchema,
]);
export type SpindleLogFrame = v.InferOutput<typeof spindleLogFrameSchema>;
