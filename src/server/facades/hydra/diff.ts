import * as v from "valibot";
import type {
  Attempt,
  Build,
  BuildStatus,
  Evaluation,
  HydraBuild,
  HydraBuildOutput,
  HydraEval,
  HydraJobset,
  HydraProject,
  Jobset,
  Project,
} from "../../../shared/protocol.ts";

export interface FlakeLockLocked {
  type?: string | undefined;
  owner?: string | undefined;
  repo?: string | undefined;
  ref?: string | undefined;
  rev?: string | undefined;
  narHash?: string | undefined;
  url?: string | undefined;
  path?: string | undefined;
  lastModified?: number | undefined;
}

const flakeLockLockedSchema = v.object({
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

const flakeLockNodeSchema = v.object({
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

export interface FlakeLockInputSummary {
  name: string;
  nodeKey: string;
  type: string | null;
  uri: string | null;
  rev: string | null;
  narHash: string | null;
  ref: string | null;
  lastModified: number | null;
}

export interface FlakeLockInputChange {
  name: string;
  previous: FlakeLockInputSummary;
  current: FlakeLockInputSummary;
}

export interface FlakeLockDiff {
  added: FlakeLockInputSummary[];
  removed: FlakeLockInputSummary[];
  updated: FlakeLockInputChange[];
}

export interface EvalDiffEntry {
  build: Build;
  previousStatus: BuildStatus | null;
}

export interface EvalDiffResult {
  newlyFailing: EvalDiffEntry[];
  newlySucceeding: EvalDiffEntry[];
  stillFailing: EvalDiffEntry[];
  cached: Build[];
  succeeded: Build[];
  running: Build[];
  queued: Build[];
  blocked: Build[];
  added: Build[];
  removed: Build[];
}

export interface JobsetEvalCounts {
  evalCount: number;
  scheduledCount: number;
  succeededCount: number;
  failedCount: number;
  lastCheckedAtMs: number | null;
}

const positiveDigitsMinCode = 48;
const positiveDigitsMaxCode = 57;

function isAsciiDigits(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < positiveDigitsMinCode || code > positiveDigitsMaxCode) {
      return false;
    }
  }
  return true;
}

export function toHydraNumericId(rawId: string): number {
  if (isAsciiDigits(rawId)) {
    const parsed = Number(rawId);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  // FNV-1a 32-bit masked to positive signed int for Hydra JSON numeric ID slots
  let hash = 0x811c9dc5;
  for (let index = 0; index < rawId.length; index += 1) {
    hash ^= rawId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  const positive = hash & 0x7fffffff;
  return positive === 0 ? 1 : positive;
}

export function toUnixSeconds(ms: number): number {
  return Math.floor(ms / 1000);
}

export function isFailingBuildStatus(status: BuildStatus): boolean {
  return (
    status === "failed_build" ||
    status === "dependency_failed" ||
    status === "aborted_infra" ||
    status === "cancelled"
  );
}

export function isPassingBuildStatus(status: BuildStatus): boolean {
  return status === "succeeded" || status === "cached";
}

export function mapBuildToHydraStatus(
  build: Build,
  latestAttempt: Attempt | null,
): { finished: number; buildstatus: number; iscachedbuild: number } {
  switch (build.status) {
    case "cached":
      return { finished: 1, buildstatus: 0, iscachedbuild: 1 };
    case "succeeded":
      return { finished: 1, buildstatus: 0, iscachedbuild: 0 };
    case "failed_build":
      return { finished: 1, buildstatus: 1, iscachedbuild: 0 };
    case "dependency_failed":
      return { finished: 1, buildstatus: 2, iscachedbuild: 0 };
    case "aborted_infra":
      return {
        finished: 1,
        buildstatus: latestAttempt?.failureKind === "execution_timeout" ? 7 : 3,
        iscachedbuild: 0,
      };
    case "cancelled":
      return { finished: 1, buildstatus: 4, iscachedbuild: 0 };
    case "blocked":
    case "queued":
    case "running":
      return { finished: 0, buildstatus: 0, iscachedbuild: 0 };
  }
}

function projectOwner(slug: string): string {
  const slashIndex = slug.indexOf("/");
  return slashIndex > 0 ? slug.slice(0, slashIndex) : slug;
}

export function toHydraProject(project: Project, jobsets: readonly Jobset[]): HydraProject {
  return {
    name: project.slug,
    displayname: project.displayName,
    description: project.description,
    enabled: project.enabled,
    hidden: false,
    owner: projectOwner(project.slug),
    ...(project.repoUrl.length > 0 ? { homepage: project.repoUrl } : {}),
    jobsets: jobsets.filter((jobset) => !jobset.hidden).map((jobset) => jobset.name),
  };
}

export function toHydraJobset(
  project: Project,
  jobset: Jobset,
  counts: JobsetEvalCounts,
): HydraJobset {
  const hasFlake = jobset.flakeRef !== null && jobset.flakeRef.length > 0;
  return {
    name: jobset.name,
    project: project.slug,
    description: jobset.description,
    enabled: jobset.enabled ? 1 : 0,
    hidden: jobset.hidden,
    nixexprinput: hasFlake ? "flake" : "src",
    nixexprpath: hasFlake ? "flake.nix" : "release.nix",
    checkinterval: jobset.checkIntervalSec,
    schedulingshares: jobset.schedulingShares,
    keepnr: jobset.keepNr,
    type: hasFlake ? 1 : 0,
    ...(hasFlake && jobset.flakeRef !== null ? { flake: jobset.flakeRef } : {}),
    nrevals: counts.evalCount,
    nrscheduled: counts.scheduledCount,
    nrsucceeded: counts.succeededCount,
    nrfailed: counts.failedCount,
    ...(counts.lastCheckedAtMs !== null
      ? { lastcheckedtime: toUnixSeconds(counts.lastCheckedAtMs) }
      : {}),
  };
}

export function toHydraBuild(
  build: Build,
  project: Project,
  jobset: Jobset,
  attempts: readonly Attempt[],
): HydraBuild {
  const latestAttempt = attempts.length > 0 ? (attempts[attempts.length - 1] ?? null) : null;
  const firstAttempt = attempts.length > 0 ? (attempts[0] ?? null) : null;
  const hydraStatus = mapBuildToHydraStatus(build, latestAttempt);
  const buildoutputs: Record<string, HydraBuildOutput> = {};
  for (const output of build.outputs) {
    buildoutputs[output.name] = { path: output.outPath, name: output.name };
  }
  const startMs = firstAttempt?.startedAt ?? build.createdAt;
  const stopMs = build.finishedAt ?? latestAttempt?.finishedAt ?? null;

  return {
    id: toHydraNumericId(build.id),
    project: project.slug,
    jobset: jobset.name,
    jobsetevals: [toHydraNumericId(build.evaluationId)],
    job: build.attrPath,
    system: build.system,
    nixname: build.nixName,
    drvpath: build.drvPath,
    finished: hydraStatus.finished,
    buildstatus: hydraStatus.buildstatus,
    timestamp: toUnixSeconds(build.createdAt),
    starttime: toUnixSeconds(startMs),
    ...(stopMs !== null ? { stoptime: toUnixSeconds(stopMs) } : {}),
    priority: build.priority,
    iscachedbuild: hydraStatus.iscachedbuild,
    buildoutputs,
  };
}

export function parseFlakeLock(input: FlakeLock | string | null | undefined): FlakeLock | null {
  if (input === null || input === undefined) {
    return null;
  }
  let raw: unknown = input;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input) as unknown;
    } catch {
      return null;
    }
  }
  const parsed = v.safeParse(flakeLockSchema, raw);
  return parsed.success ? parsed.output : null;
}

function formatLockedUri(locked: FlakeLockLocked | undefined): string | null {
  if (!locked) {
    return null;
  }
  if (locked.url) {
    return locked.url;
  }
  if (locked.type === "github" && locked.owner && locked.repo) {
    return `github:${locked.owner}/${locked.repo}${locked.rev ? `/${locked.rev}` : ""}`;
  }
  if (locked.type === "gitlab" && locked.owner && locked.repo) {
    return `gitlab:${locked.owner}/${locked.repo}${locked.rev ? `/${locked.rev}` : ""}`;
  }
  if (locked.type === "path" && locked.path) {
    return `path:${locked.path}`;
  }
  return locked.type ?? null;
}

const maxFollowDepth = 16;

function resolveInputTarget(lock: FlakeLock, target: string | string[], depth = 0): string | null {
  if (depth > maxFollowDepth) {
    return null;
  }
  if (typeof target === "string") {
    return Object.hasOwn(lock.nodes, target) ? target : null;
  }
  let currentKey = lock.root;
  for (const segment of target) {
    const currentNode = Object.hasOwn(lock.nodes, currentKey) ? lock.nodes[currentKey] : undefined;
    const next =
      currentNode?.inputs && Object.hasOwn(currentNode.inputs, segment)
        ? currentNode.inputs[segment]
        : undefined;
    if (next === undefined) {
      return null;
    }
    if (typeof next === "string") {
      currentKey = next;
    } else {
      const resolved = resolveInputTarget(lock, next, depth + 1);
      if (resolved === null) {
        return null;
      }
      currentKey = resolved;
    }
  }
  return Object.hasOwn(lock.nodes, currentKey) ? currentKey : null;
}

export function extractFlakeLockInputs(lock: FlakeLock): FlakeLockInputSummary[] {
  const rootNode = Object.hasOwn(lock.nodes, lock.root) ? lock.nodes[lock.root] : undefined;
  const rootInputs = rootNode?.inputs;
  if (!rootInputs) {
    return [];
  }
  const summaries: FlakeLockInputSummary[] = [];
  for (const [name, target] of Object.entries(rootInputs)) {
    const nodeKey = resolveInputTarget(lock, target);
    if (nodeKey === null) {
      continue;
    }
    const locked = lock.nodes[nodeKey]?.locked;
    summaries.push({
      name,
      nodeKey,
      type: locked?.type ?? null,
      uri: formatLockedUri(locked),
      rev: locked?.rev ?? null,
      narHash: locked?.narHash ?? null,
      ref: locked?.ref ?? null,
      lastModified: locked?.lastModified ?? null,
    });
  }
  summaries.sort((left, right) => left.name.localeCompare(right.name));
  return summaries;
}

export function diffFlakeLocks(
  previousInput: FlakeLock | string | null | undefined,
  currentInput: FlakeLock | string | null | undefined,
): FlakeLockDiff | null {
  const previousLock = parseFlakeLock(previousInput);
  const currentLock = parseFlakeLock(currentInput);
  if (previousLock === null && currentLock === null) {
    return null;
  }
  const previousMap = new Map(
    (previousLock ? extractFlakeLockInputs(previousLock) : []).map((item) => [item.name, item]),
  );
  const currentMap = new Map(
    (currentLock ? extractFlakeLockInputs(currentLock) : []).map((item) => [item.name, item]),
  );
  const added: FlakeLockInputSummary[] = [];
  const removed: FlakeLockInputSummary[] = [];
  const updated: FlakeLockInputChange[] = [];

  for (const [name, current] of currentMap) {
    const previous = previousMap.get(name);
    if (!previous) {
      added.push(current);
      continue;
    }
    if (
      previous.rev !== current.rev ||
      previous.narHash !== current.narHash ||
      previous.uri !== current.uri ||
      previous.type !== current.type
    ) {
      updated.push({ name, previous, current });
    }
  }
  for (const [name, previous] of previousMap) {
    if (!currentMap.has(name)) {
      removed.push(previous);
    }
  }

  added.sort((left, right) => left.name.localeCompare(right.name));
  removed.sort((left, right) => left.name.localeCompare(right.name));
  updated.sort((left, right) => left.name.localeCompare(right.name));
  return { added, removed, updated };
}

export function flakeLockToHydraInputs(
  evaluation: Evaluation,
  lock: FlakeLock | null,
): HydraEval["jobsetevalinputs"] {
  if (lock !== null) {
    const result: HydraEval["jobsetevalinputs"] = {};
    for (const input of extractFlakeLockInputs(lock)) {
      result[input.name] = {
        ...(input.type !== null ? { type: input.type } : {}),
        ...(input.uri !== null ? { uri: input.uri } : {}),
        ...(input.rev !== null ? { revision: input.rev } : {}),
      };
    }
    return result;
  }
  return {
    flake: {
      type: "flake",
      ...(evaluation.flakeRef !== null ? { uri: evaluation.flakeRef } : {}),
      revision: evaluation.commitSha,
    },
  };
}

export function toHydraEval(
  evaluation: Evaluation,
  builds: readonly Pick<Build, "id" | "isCached">[],
  lock: FlakeLock | null,
): HydraEval {
  const evalDurationSec =
    evaluation.finishedAt !== null
      ? Math.max(0, toUnixSeconds(evaluation.finishedAt - evaluation.startedAt))
      : undefined;
  return {
    id: toHydraNumericId(evaluation.id),
    jobsetevalinputs: flakeLockToHydraInputs(evaluation, lock),
    builds: builds.map((build) => toHydraNumericId(build.id)),
    hasnewbuilds: builds.some((build) => !build.isCached) ? 1 : 0,
    timestamp: toUnixSeconds(evaluation.createdAt),
    ...(evaluation.flakeRef !== null ? { flake: evaluation.flakeRef } : {}),
    checkouttime: 0,
    ...(evalDurationSec !== undefined ? { evaltime: evalDurationSec } : {}),
  };
}

function buildKey(build: Build): string {
  return `${build.system}\0${build.attrPath}`;
}

export function diffEvaluations(
  previousBuilds: readonly Build[] | null,
  currentBuilds: readonly Build[],
): EvalDiffResult {
  const hasPrevious = previousBuilds !== null;
  const previousByKey = new Map<string, Build>();
  if (previousBuilds !== null) {
    for (const build of previousBuilds) {
      previousByKey.set(buildKey(build), build);
    }
  }
  const currentKeys = new Set<string>();

  const newlyFailing: EvalDiffEntry[] = [];
  const newlySucceeding: EvalDiffEntry[] = [];
  const stillFailing: EvalDiffEntry[] = [];
  const cached: Build[] = [];
  const succeeded: Build[] = [];
  const running: Build[] = [];
  const queued: Build[] = [];
  const blocked: Build[] = [];
  const added: Build[] = [];
  const removed: Build[] = [];

  for (const build of currentBuilds) {
    const key = buildKey(build);
    currentKeys.add(key);

    switch (build.status) {
      case "cached":
        cached.push(build);
        break;
      case "succeeded":
        succeeded.push(build);
        break;
      case "running":
        running.push(build);
        break;
      case "queued":
        queued.push(build);
        break;
      case "blocked":
        blocked.push(build);
        break;
      default:
        break;
    }

    if (!hasPrevious) {
      continue;
    }
    const previous = previousByKey.get(key);
    if (!previous) {
      added.push(build);
      continue;
    }
    const prevFailing = isFailingBuildStatus(previous.status);
    const currFailing = isFailingBuildStatus(build.status);
    const prevPassing = isPassingBuildStatus(previous.status);
    const currPassing = isPassingBuildStatus(build.status);

    if (prevPassing && currFailing) {
      newlyFailing.push({ build, previousStatus: previous.status });
    } else if (prevFailing && currPassing) {
      newlySucceeding.push({ build, previousStatus: previous.status });
    } else if (prevFailing && currFailing) {
      stillFailing.push({ build, previousStatus: previous.status });
    }
  }

  if (previousBuilds !== null) {
    for (const previous of previousBuilds) {
      if (!currentKeys.has(buildKey(previous))) {
        removed.push(previous);
      }
    }
  }

  return {
    newlyFailing,
    newlySucceeding,
    stillFailing,
    cached,
    succeeded,
    running,
    queued,
    blocked,
    added,
    removed,
  };
}
