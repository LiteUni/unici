import { decodeUtf8 } from "../../../shared/encoding.ts";
import type {
  Build,
  BuildStatus,
  EvalBinding,
  Evaluation,
  EvaluationStatus,
  SpindleGetPipeline,
  SpindleLogFrame,
  SpindlePipelineSummary,
  SpindleWorkflowDefinition,
} from "../../../shared/protocol.ts";
import type { LogChunkRecord } from "../../db/repository.ts";

export const spindleCollapsedBuildThreshold = 15;
export const spindleVirtualWorkflowName = "nix-flake";
export const spindleVirtualWorkflowPath = ".tangled/workflows/nix-flake.yml";

export function buildTangledProjectSlug(repoDid: string, repoName: string): string {
  return `${repoDid}/${repoName}`;
}

export function parseRepoParam(raw: string): { did: string; name: string } | null {
  const slashIndex = raw.indexOf("/");
  if (slashIndex <= 0 || slashIndex === raw.length - 1) {
    return null;
  }
  const did = raw.slice(0, slashIndex);
  const name = raw.slice(slashIndex + 1);
  if (!did.startsWith("did:") || name.includes("/")) {
    return null;
  }
  return { did, name };
}

export function parseSlugToRepo(slug: string): { did: string; name: string } {
  const parsed = parseRepoParam(slug);
  if (parsed) {
    return parsed;
  }
  const slashIndex = slug.indexOf("/");
  if (slashIndex > 0) {
    return { did: slug.slice(0, slashIndex), name: slug.slice(slashIndex + 1) };
  }
  return { did: "did:web:unknown.invalid", name: slug };
}

export function buildPipelineChannelKey(evaluationId: string): string {
  return `pipeline:${evaluationId}`;
}

export function isTerminalEvaluationStatus(status: EvaluationStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

export function buildWorkflowDefinition(publicBaseUrl: string): SpindleWorkflowDefinition {
  return {
    name: spindleVirtualWorkflowName,
    path: spindleVirtualWorkflowPath,
    description: `Virtual Nix flake workflow served by unici (${publicBaseUrl})`,
    triggers: ["push", "pull_request", "manual", "tag"],
  };
}

export function mapEvaluationToPipelineSummary(params: {
  evaluation: Evaluation;
  projectSlug: string;
  bindings: readonly EvalBinding[];
  knot?: string;
}): SpindlePipelineSummary {
  const tangledBinding = params.bindings.find((entry) => entry.platform === "tangled");
  const parsedSlug = parseSlugToRepo(params.projectSlug);
  const repoDid = tangledBinding?.repoDid ?? parsedSlug.did;
  const repoName = tangledBinding?.repoName ?? parsedSlug.name;
  return {
    id: params.evaluation.id,
    repo: {
      did: repoDid,
      name: repoName,
      ...(params.knot !== undefined ? { knot: params.knot } : {}),
    },
    workflow: spindleVirtualWorkflowName,
    ref: params.evaluation.gitRef,
    rev: params.evaluation.commitSha,
    status: params.evaluation.status,
    createdAt: params.evaluation.createdAt,
    startedAt: params.evaluation.startedAt,
    finishedAt: params.evaluation.finishedAt,
  };
}

const aggregateStatusPriority: Record<BuildStatus, number> = {
  running: 9,
  queued: 8,
  blocked: 7,
  failed_build: 6,
  aborted_infra: 5,
  dependency_failed: 4,
  cancelled: 3,
  succeeded: 2,
  cached: 1,
};

function aggregateSystemStatus(builds: readonly Build[]): BuildStatus {
  let winner: BuildStatus = "cached";
  let highestPriority = 0;
  for (const build of builds) {
    const priority = aggregateStatusPriority[build.status];
    if (priority > highestPriority) {
      highestPriority = priority;
      winner = build.status;
    }
  }
  return winner;
}

export interface MappedPipelineJobs {
  jobs: SpindleGetPipeline["jobs"];
  collapsed: boolean;
  totalBuilds: number;
  detailsUrl: string;
}

export function mapBuildsToSpindleJobs(params: {
  evaluationId: string;
  builds: readonly Build[];
  publicBaseUrl: string;
}): MappedPipelineJobs {
  const detailsUrl = `${params.publicBaseUrl}/eval/${params.evaluationId}`;
  if (params.builds.length <= spindleCollapsedBuildThreshold) {
    return {
      collapsed: false,
      totalBuilds: params.builds.length,
      detailsUrl,
      jobs: params.builds.map((build) => ({
        id: build.id,
        name: build.attrPath,
        system: build.system,
        status: build.status,
        drvPath: build.drvPath,
        attemptId: build.currentAttemptId,
      })),
    };
  }

  // Collapse large evaluations per system to keep Spindle workflow lists concise
  const bySystem = new Map<string, Build[]>();
  for (const build of params.builds) {
    const group = bySystem.get(build.system) ?? [];
    group.push(build);
    bySystem.set(build.system, group);
  }

  const jobs: SpindleGetPipeline["jobs"] = [];
  for (const [system, group] of [...bySystem.entries()].toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const activeBuild = group.find((entry) => entry.currentAttemptId !== null);
    jobs.push({
      id: `system:${params.evaluationId}:${system}`,
      name: `${system} (${group.length} builds)`,
      system,
      status: aggregateSystemStatus(group),
      drvPath: `summary:${system}`,
      attemptId: activeBuild?.currentAttemptId ?? null,
    });
  }
  return {
    collapsed: true,
    totalBuilds: params.builds.length,
    detailsUrl,
    jobs,
  };
}

export function buildLogBackfillFrames(params: {
  evaluationId: string;
  totalBuildCount: number;
  chunks: readonly LogChunkRecord[];
  publicBaseUrl: string;
  isTerminal: boolean;
}): SpindleLogFrame[] {
  const frames: SpindleLogFrame[] = [{ type: "control", state: "backfill" }];
  if (params.totalBuildCount > spindleCollapsedBuildThreshold) {
    frames.push({
      type: "data",
      cursor: 0,
      stream: "system",
      chunk: `Collapsed ${params.totalBuildCount} builds by system. Full details: ${params.publicBaseUrl}/eval/${params.evaluationId}\n`,
    });
  }
  let lastCursor = 0;
  for (const chunk of params.chunks) {
    lastCursor = Math.max(lastCursor, chunk.id);
    frames.push({
      type: "data",
      cursor: chunk.id,
      stream: chunk.stream,
      chunk: decodeUtf8(chunk.payload),
      timestamp: chunk.createdAt,
    });
  }
  frames.push({
    type: "control",
    state: params.isTerminal ? "eof" : "live",
    cursor: lastCursor,
  });
  return frames;
}
