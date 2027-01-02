import * as v from "valibot";
import { evaluationStatusSchema, logStreamSchema } from "./models.ts";

export const spindleWorkflowStatusSchema = v.picklist([
  "blocked",
  "pending",
  "running",
  "success",
  "failed",
  "timeout",
  "cancelled",
]);
export type SpindleWorkflowStatus = v.InferOutput<typeof spindleWorkflowStatusSchema>;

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
  stream: v.optional(logStreamSchema, "stdout"),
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
