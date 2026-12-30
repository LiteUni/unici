import * as v from "valibot";
import { ingestPlanBuildSchema } from "./protocol.ts";

export type IngestPlanBuild = v.InferOutput<typeof ingestPlanBuildSchema>;

const nixEvalJobSchema = v.looseObject({
  attr: v.optional(v.string()),
  attrPath: v.optional(v.union([v.string(), v.array(v.string())])),
  system: v.optional(v.string()),
  drvPath: v.optional(v.string()),
  outputPath: v.optional(v.string()),
  name: v.optional(v.string()),
  outputs: v.optional(v.record(v.string(), v.string())),
  isCached: v.optional(v.boolean()),
  cacheStatus: v.optional(v.string()),
  constituents: v.optional(v.array(v.string())),
  error: v.optional(v.string()),
});

type NixEvalJob = v.InferOutput<typeof nixEvalJobSchema>;

export interface NixEvalAttributeError {
  attrPath: string;
  error: string;
}

export interface ParsedNixEvalJobs {
  builds: IngestPlanBuild[];
  errors: NixEvalAttributeError[];
}

function resolveAttrPath(job: NixEvalJob, hasOutputPath: boolean): string {
  if (typeof job.attr === "string" && job.attr.length > 0) {
    return job.attr;
  }
  if (typeof job.attrPath === "string" && job.attrPath.length > 0) {
    return job.attrPath;
  }
  if (Array.isArray(job.attrPath) && job.attrPath.length > 0) {
    return job.attrPath.join(".");
  }
  // nix-actions target arrays omit attr/attrPath and identify targets via name + outputPath
  if (hasOutputPath && typeof job.name === "string" && job.name.length > 0) {
    return job.name;
  }
  return "";
}

function convertEvalJob(job: NixEvalJob, result: ParsedNixEvalJobs): void {
  const outputPath =
    typeof job.outputPath === "string" && job.outputPath.length > 0 ? job.outputPath : null;
  const attrPath = resolveAttrPath(job, outputPath !== null);
  if (typeof job.error === "string" && job.error.length > 0) {
    result.errors.push({ attrPath: attrPath || "<unknown>", error: job.error });
    return;
  }
  const drvPath =
    typeof job.drvPath === "string" && job.drvPath.length > 0 ? job.drvPath : outputPath;
  const outputs =
    job.outputs !== undefined
      ? Object.entries(job.outputs).map(([name, outPath]) => ({
          name,
          outPath,
        }))
      : outputPath !== null
        ? [{ name: "out", outPath: outputPath }]
        : null;
  if (attrPath.length === 0 || !job.system || !drvPath || !job.name || outputs === null) {
    throw new Error(`Invalid nix-eval-jobs entry for "${attrPath || "<unknown>"}"`);
  }
  const isCached = job.isCached ?? job.cacheStatus === "cached";
  result.builds.push({
    attrPath,
    system: job.system,
    drvPath,
    nixName: job.name,
    isCached,
    priority: 100,
    dependsOnDrvPaths: job.constituents ?? [],
    outputs,
  });
}

function parseSingleEvalObject(entry: unknown, result: ParsedNixEvalJobs): void {
  const planParsed = v.safeParse(ingestPlanBuildSchema, entry);
  if (planParsed.success) {
    result.builds.push(planParsed.output);
    return;
  }
  const jobParsed = v.safeParse(nixEvalJobSchema, entry);
  if (!jobParsed.success) {
    throw new Error(
      `Invalid evaluation target entry: ${jobParsed.issues[0]?.message ?? "unexpected shape"}`,
    );
  }
  convertEvalJob(jobParsed.output, result);
}

export function parseNixEvalJobsOutput(raw: string): ParsedNixEvalJobs {
  const trimmed = raw.trim();
  const result: ParsedNixEvalJobs = { builds: [], errors: [] };
  if (trimmed.length === 0) {
    return result;
  }
  if (trimmed.startsWith("[")) {
    const decoded: unknown = JSON.parse(trimmed);
    if (!Array.isArray(decoded)) {
      throw new Error("Expected JSON array for evaluation targets");
    }
    for (const entry of decoded) {
      parseSingleEvalObject(entry, result);
    }
    return result;
  }
  for (const line of trimmed.split("\n")) {
    const lineTrimmed = line.trim();
    if (lineTrimmed.length === 0) {
      continue;
    }
    const decoded: unknown = JSON.parse(lineTrimmed);
    parseSingleEvalObject(decoded, result);
  }
  return result;
}
