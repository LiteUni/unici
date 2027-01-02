import * as v from "valibot";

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

export const flakeLockLockedSchema = v.object({
  type: v.optional(v.string()),
  owner: v.optional(v.string()),
  repo: v.optional(v.string()),
  ref: v.optional(v.string()),
  rev: v.optional(v.string()),
  narHash: v.optional(v.string()),
  url: v.optional(v.string()),
  path: v.optional(v.string()),
  lastModified: v.optional(v.number()),
});
export type FlakeLockLocked = v.InferOutput<typeof flakeLockLockedSchema>;

export const flakeLockNodeSchema = v.object({
  inputs: v.optional(v.record(v.string(), v.union([v.string(), v.array(v.string())]))),
  locked: v.optional(flakeLockLockedSchema),
  original: v.optional(v.record(v.string(), v.unknown())),
});

export const flakeLockSchema = v.object({
  version: v.optional(v.number()),
  root: v.string(),
  nodes: v.record(v.string(), flakeLockNodeSchema),
});
export type FlakeLock = v.InferOutput<typeof flakeLockSchema>;

export const flakeLockInputSummarySchema = v.object({
  name: v.string(),
  nodeKey: v.string(),
  type: v.nullable(v.string()),
  uri: v.nullable(v.string()),
  rev: v.nullable(v.string()),
  narHash: v.nullable(v.string()),
  ref: v.nullable(v.string()),
  lastModified: v.nullable(v.number()),
});
export type FlakeLockInputSummary = v.InferOutput<typeof flakeLockInputSummarySchema>;

export const flakeLockInputChangeSchema = v.object({
  name: v.string(),
  previous: flakeLockInputSummarySchema,
  current: flakeLockInputSummarySchema,
});
export type FlakeLockInputChange = v.InferOutput<typeof flakeLockInputChangeSchema>;

export const flakeLockDiffSchema = v.object({
  added: v.array(flakeLockInputSummarySchema),
  removed: v.array(flakeLockInputSummarySchema),
  updated: v.array(flakeLockInputChangeSchema),
});
export type FlakeLockDiff = v.InferOutput<typeof flakeLockDiffSchema>;
