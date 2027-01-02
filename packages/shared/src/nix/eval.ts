import * as v from "valibot";
import { ingestPlanBuildSchema } from "../domain/ingest.ts";

export type IngestPlanBuild = v.InferOutput<typeof ingestPlanBuildSchema>;

const nixEvalJobSchema = v.looseObject({
  attr: v.optional(v.string()),
  attrPath: v.optional(v.union([v.string(), v.array(v.string())])),
  outputName: v.optional(v.string()),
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
  const outputName =
    typeof job.outputName === "string" && job.outputName.length > 0 ? job.outputName : "out";
  const outputs =
    job.outputs !== undefined
      ? Object.entries(job.outputs).map(([name, outPath]) => ({
          name,
          outPath,
        }))
      : outputPath !== null
        ? [{ name: outputName, outPath: outputPath }]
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

function mergeBuildsByDrvPath(builds: readonly IngestPlanBuild[]): IngestPlanBuild[] {
  const merged = new Map<
    string,
    {
      build: IngestPlanBuild;
      depSet: Set<string>;
      outputKeys: Set<string>;
    }
  >();
  for (const build of builds) {
    let entry = merged.get(build.drvPath);
    if (!entry) {
      entry = {
        build: { ...build, dependsOnDrvPaths: [], outputs: [] },
        depSet: new Set<string>(),
        outputKeys: new Set<string>(),
      };
      merged.set(build.drvPath, entry);
    } else {
      entry.build.isCached = entry.build.isCached && build.isCached;
      entry.build.priority = Math.min(entry.build.priority, build.priority);
    }
    for (const dep of build.dependsOnDrvPaths) {
      if (dep !== build.drvPath && !entry.depSet.has(dep)) {
        entry.depSet.add(dep);
        entry.build.dependsOnDrvPaths.push(dep);
      }
    }
    for (const output of build.outputs) {
      const key = `${output.name}\0${output.outPath}`;
      if (!entry.outputKeys.has(key)) {
        entry.outputKeys.add(key);
        entry.build.outputs.push(output);
      }
    }
  }
  return [...merged.values()].map((entry) => entry.build);
}

export function applyScheduledTargetsOverlay(
  candidates: readonly IngestPlanBuild[],
  scheduled: readonly IngestPlanBuild[],
): IngestPlanBuild[] {
  const scheduledDrvPaths = new Set<string>();
  const scheduledOutPaths = new Set<string>();
  for (const entry of scheduled) {
    scheduledDrvPaths.add(entry.drvPath);
    for (const output of entry.outputs) {
      scheduledOutPaths.add(output.outPath);
    }
  }
  const seenDrvPaths = new Set<string>();
  const seenOutPaths = new Set<string>();
  const result: IngestPlanBuild[] = [];
  for (const candidate of candidates) {
    seenDrvPaths.add(candidate.drvPath);
    let isScheduled = scheduledDrvPaths.has(candidate.drvPath);
    for (const output of candidate.outputs) {
      seenOutPaths.add(output.outPath);
      if (scheduledOutPaths.has(output.outPath)) {
        isScheduled = true;
      }
    }
    result.push({ ...candidate, isCached: !isScheduled });
  }
  for (const entry of scheduled) {
    const alreadyPresent =
      seenDrvPaths.has(entry.drvPath) ||
      entry.outputs.some((output) => seenOutPaths.has(output.outPath));
    if (alreadyPresent) {
      continue;
    }
    seenDrvPaths.add(entry.drvPath);
    for (const output of entry.outputs) {
      seenOutPaths.add(output.outPath);
    }
    result.push({ ...entry, isCached: false });
  }
  return result;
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
  } else {
    for (const line of trimmed.split("\n")) {
      const lineTrimmed = line.trim();
      if (lineTrimmed.length === 0) {
        continue;
      }
      const decoded: unknown = JSON.parse(lineTrimmed);
      parseSingleEvalObject(decoded, result);
    }
  }
  return { builds: mergeBuildsByDrvPath(result.builds), errors: result.errors };
}
