import type { Build, BuildStatus, SpindleLogFrame } from "@unici/shared";
import type { SqlDatabase } from "../../db/database.ts";
import {
  appendLogChunksBatch,
  getBuildLogBytesBatch,
  getEvaluationLogBytes,
} from "../../db/repository.ts";
import { assignWorkflowsAndSteps } from "../../facades/spindle/mapping.ts";
import {
  LogQuotaExceededError,
  maxBuildLogBytes,
  maxEvaluationLogBytes,
  maxLogChunkBytes,
  type GithubIngestDeps,
  type LogQuotaTracker,
} from "./auth.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  const bytes = textEncoder.encode(text);
  if (bytes.byteLength <= maxBytes) {
    return [text];
  }
  const chunks: string[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    let end = Math.min(offset + maxBytes, bytes.byteLength);
    // Avoid splitting multi-byte UTF-8 continuation bytes (0b10xxxxxx)
    while (end > offset && end < bytes.byteLength && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
      end -= 1;
    }
    if (end === offset) {
      end = Math.min(offset + maxBytes, bytes.byteLength);
    }
    chunks.push(textDecoder.decode(bytes.subarray(offset, end)));
    offset = end;
  }
  return chunks;
}

export async function lookupLightBuildStep(
  db: SqlDatabase,
  evaluationId: string,
  buildId: string,
  attemptNo?: number,
): Promise<{ workflow: string; step: number } | null> {
  const rows = await db.all<{
    id: string;
    attr_path: string;
    system: string;
    status: BuildStatus;
    created_at: number;
    finished_at: number | null;
  }>(
    "SELECT id, attr_path, system, status, created_at, finished_at FROM builds WHERE evaluation_id = ?",
    [evaluationId],
  );
  if (rows.length === 0) {
    return null;
  }
  const plan = assignWorkflowsAndSteps(
    rows.map((row) => ({
      id: row.id,
      attrPath: row.attr_path,
      system: row.system,
      status: row.status,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
    })),
  );
  const assignment = plan.stepByBuildId.get(buildId);
  if (!assignment) {
    return null;
  }
  const isSingleBuildWorkflow =
    !plan.collapsed && (plan.buildsByWorkflowId.get(assignment.workflowId)?.length ?? 0) === 1;
  return {
    workflow: assignment.workflowId,
    step:
      isSingleBuildWorkflow && attemptNo !== undefined && attemptNo > 1
        ? attemptNo
        : assignment.step,
  };
}

export function resolveAttemptStep(
  workflowPlan: ReturnType<typeof assignWorkflowsAndSteps>,
  buildId: string,
  attemptNo: number,
): { workflow?: string; step?: number } {
  const assignment = workflowPlan.stepByBuildId.get(buildId);
  if (!assignment) {
    return {};
  }
  const isSingleBuildWorkflow =
    !workflowPlan.collapsed &&
    (workflowPlan.buildsByWorkflowId.get(assignment.workflowId)?.length ?? 0) === 1;
  return {
    workflow: assignment.workflowId,
    step: isSingleBuildWorkflow && attemptNo > 1 ? attemptNo : assignment.step,
  };
}

async function persistAndEmitLogChunksBatch(params: {
  deps: GithubIngestDeps;
  evaluationId: string;
  stream: "stdout" | "stderr" | "system";
  timestamp: number;
  quota?: LogQuotaTracker;
  entries: readonly {
    buildId: string;
    attemptId: string | null;
    chunk: string;
    workflow?: string;
    step?: number;
  }[];
}): Promise<{ entryCount: number; lastChunkId: number }> {
  if (params.entries.length === 0) {
    return { entryCount: 0, lastChunkId: 0 };
  }
  const distinctBuildIds = [...new Set(params.entries.map((entry) => entry.buildId))];
  const uncachedBuildIds = distinctBuildIds.filter(
    (buildId) => !params.quota?.buildBytes.has(buildId),
  );
  const [evalBytes, fetchedBuildBytes] = await Promise.all([
    params.quota?.evalBytes !== null && params.quota?.evalBytes !== undefined
      ? Promise.resolve(params.quota.evalBytes)
      : getEvaluationLogBytes(params.deps.db, params.evaluationId),
    getBuildLogBytesBatch(params.deps.db, uncachedBuildIds),
  ]);
  const buildTotals = new Map<string, number>();
  for (const buildId of distinctBuildIds) {
    buildTotals.set(
      buildId,
      params.quota?.buildBytes.get(buildId) ?? fetchedBuildBytes.get(buildId) ?? 0,
    );
  }
  let nextEvalBytes = evalBytes;
  const rowsToInsert: Array<{
    buildId: string;
    attemptId: string | null;
    stream: "stdout" | "stderr" | "system";
    payload: string;
  }> = [];
  const frameMeta: Array<{
    slice: string;
    workflow?: string;
    step?: number;
  }> = [];

  for (const entry of params.entries) {
    const entryBytes = textEncoder.encode(entry.chunk).byteLength;
    const nextBuildBytes = (buildTotals.get(entry.buildId) ?? 0) + entryBytes;
    if (nextBuildBytes > maxBuildLogBytes) {
      throw new LogQuotaExceededError(`build log quota exceeded (${maxBuildLogBytes} bytes)`);
    }
    nextEvalBytes += entryBytes;
    if (nextEvalBytes > maxEvaluationLogBytes) {
      throw new LogQuotaExceededError(
        `evaluation log quota exceeded (${maxEvaluationLogBytes} bytes)`,
      );
    }
    buildTotals.set(entry.buildId, nextBuildBytes);
    for (const slice of splitUtf8Chunks(entry.chunk, maxLogChunkBytes)) {
      rowsToInsert.push({
        buildId: entry.buildId,
        attemptId: entry.attemptId,
        stream: params.stream,
        payload: slice,
      });
      frameMeta.push({
        slice,
        ...(entry.workflow !== undefined ? { workflow: entry.workflow } : {}),
        ...(entry.step !== undefined ? { step: entry.step } : {}),
      });
    }
  }

  const chunkIds = await appendLogChunksBatch(params.deps.db, rowsToInsert);
  if (params.quota) {
    for (const [buildId, total] of buildTotals) {
      params.quota.buildBytes.set(buildId, total);
    }
    params.quota.evalBytes = nextEvalBytes;
  }

  const frames: SpindleLogFrame[] = frameMeta.map((meta, index) => ({
    type: "data",
    cursor: chunkIds[index] ?? 0,
    stream: params.stream,
    chunk: meta.slice,
    timestamp: params.timestamp,
    ...(meta.workflow !== undefined ? { workflow: meta.workflow } : {}),
    ...(meta.step !== undefined ? { step: meta.step } : {}),
  }));
  if (params.deps.onLogFrames) {
    await params.deps.onLogFrames(params.evaluationId, frames);
  } else if (params.deps.onLogFrame) {
    for (const frame of frames) {
      await params.deps.onLogFrame(params.evaluationId, frame);
    }
  }
  return { entryCount: params.entries.length, lastChunkId: chunkIds[chunkIds.length - 1] ?? 0 };
}

export async function emitAttributedLogChunksBatch(params: {
  deps: GithubIngestDeps;
  evaluationId: string;
  stream: "stdout" | "stderr" | "system";
  timestamp: number;
  quota: LogQuotaTracker;
  entries: readonly {
    buildId: string;
    attemptId: string | null;
    chunk: string;
    workflow?: string;
    step?: number;
  }[];
}): Promise<number> {
  const result = await persistAndEmitLogChunksBatch(params);
  return result.entryCount;
}

export async function emitLogChunks(params: {
  deps: GithubIngestDeps;
  buildId: string;
  evaluationId: string;
  attemptId?: string | null;
  stream: "stdout" | "stderr" | "system";
  chunk: string;
  timestamp: number;
  workflow?: string;
  step?: number;
  quota?: LogQuotaTracker;
}): Promise<number> {
  const result = await persistAndEmitLogChunksBatch({
    deps: params.deps,
    evaluationId: params.evaluationId,
    stream: params.stream,
    timestamp: params.timestamp,
    quota: params.quota,
    entries: [
      {
        buildId: params.buildId,
        attemptId: params.attemptId ?? null,
        chunk: params.chunk,
        workflow: params.workflow,
        step: params.step,
      },
    ],
  });
  return result.lastChunkId;
}

function extractNixStoreDrvPath(line: string): string | null {
  let searchFrom = 0;
  while (searchFrom < line.length) {
    const start = line.indexOf("/nix/store/", searchFrom);
    if (start === -1) {
      return null;
    }
    const end = line.indexOf(".drv", start + "/nix/store/".length);
    if (end === -1) {
      return null;
    }
    const candidate = line.slice(start, end + ".drv".length);
    if (!candidate.includes(" ") && !candidate.includes("'") && !candidate.includes('"')) {
      return candidate;
    }
    searchFrom = start + "/nix/store/".length;
  }
  return null;
}

function stripVersionSuffix(nixName: string): string {
  const parts = nixName.split("-");
  if (parts.length < 2) {
    return nixName;
  }
  const last = parts[parts.length - 1]!;
  const firstCode = last.charCodeAt(0);
  if (firstCode >= 48 && firstCode <= 57) {
    return parts.slice(0, -1).join("-");
  }
  return nixName;
}

function buildUniqueLogPrefixMap(builds: readonly Build[]): Map<string, Build> {
  const candidates = builds.filter((build) => !build.isCached && build.status !== "cached");
  const pool = candidates.length > 0 ? candidates : builds;
  const counts = new Map<string, Build[]>();
  const addKey = (key: string, build: Build) => {
    if (key.length === 0) {
      return;
    }
    const group = counts.get(key) ?? [];
    if (!group.includes(build)) {
      group.push(build);
      counts.set(key, group);
    }
  };
  for (const build of pool) {
    addKey(build.nixName, build);
    addKey(stripVersionSuffix(build.nixName), build);
  }
  const unique = new Map<string, Build>();
  for (const [key, group] of counts) {
    if (group.length === 1) {
      unique.set(key, group[0]!);
    }
  }
  return unique;
}

export function attributeChunkToBuilds(params: {
  chunk: string;
  builds: readonly Build[];
  buildByDrv: ReadonlyMap<string, Build>;
}): Array<{ build: Build; chunk: string }> {
  const { chunk, builds, buildByDrv } = params;
  if (builds.length === 0) {
    return [];
  }
  if (builds.length === 1) {
    return [{ build: builds[0]!, chunk }];
  }
  const fallbackBuild =
    builds.find((build) => build.status === "failed_build" || build.status === "aborted_infra") ??
    builds.find((build) => !build.isCached && build.status !== "cached") ??
    builds[0]!;
  const prefixMap = buildUniqueLogPrefixMap(builds);
  const rawLines = chunk.split("\n");
  const hasTrailingNewline = rawLines.length > 1 && rawLines[rawLines.length - 1] === "";
  if (hasTrailingNewline) {
    rawLines.pop();
  }

  const groups: Array<{ build: Build; lines: string[] }> = [];
  let activeBuild = fallbackBuild;

  for (const line of rawLines) {
    let matched: Build | undefined;
    if (line.startsWith("@nix ")) {
      try {
        const payload = JSON.parse(line.slice("@nix ".length)) as {
          drv?: unknown;
          drvPath?: unknown;
          fields?: unknown;
        };
        if (typeof payload.drvPath === "string") {
          matched = buildByDrv.get(payload.drvPath);
        } else if (typeof payload.drv === "string") {
          matched = buildByDrv.get(payload.drv);
        } else if (Array.isArray(payload.fields)) {
          for (const field of payload.fields) {
            if (typeof field === "string") {
              const drv = extractNixStoreDrvPath(field);
              if (drv && buildByDrv.has(drv)) {
                matched = buildByDrv.get(drv);
                break;
              }
            }
          }
        }
      } catch {
        // Leave unparseable @nix lines on the active build
      }
    } else {
      const drv = extractNixStoreDrvPath(line);
      if (drv && buildByDrv.has(drv)) {
        matched = buildByDrv.get(drv);
      } else {
        const sepIdx = line.indexOf("> ");
        if (sepIdx > 0 && sepIdx <= 80) {
          const prefix = line.slice(0, sepIdx).trim();
          matched = prefixMap.get(prefix);
        }
      }
    }

    const lineBuild = matched ?? activeBuild;
    if (matched) {
      activeBuild = matched;
    }
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && lastGroup.build.id === lineBuild.id) {
      lastGroup.lines.push(line);
    } else {
      groups.push({ build: lineBuild, lines: [line] });
    }
  }

  return groups.map((group, index) => ({
    build: group.build,
    chunk: group.lines.join("\n") + (hasTrailingNewline || index < groups.length - 1 ? "\n" : ""),
  }));
}
