import { decodeUtf8 } from "../../../shared/encoding.ts";
import type {
  BuildStatus,
  EvalBinding,
  Evaluation,
  EvaluationStatus,
  Project,
  SpindlePipelineSummary,
} from "../../../shared/protocol.ts";
import { encodeAtprotoEventFrame } from "../../crypto/cbor.ts";
import type { LogChunkRecord } from "../../db/repository.ts";

export const spindleCollapsedBuildThreshold = 15;
export const spindleVirtualWorkflowName = "nix-flake";
export const spindleVirtualWorkflowPath = ".tangled/workflows/nix-flake.yml";
export const spindleTriggerPush = "org.tangled.event.push";
export const spindleTriggerPullRequest = "org.tangled.event.pullRequest";
export const spindleTriggerManual = "org.tangled.ci.trigger.manual";
export const spindleFileSourceType = "org.tangled.ci.defs#fileSource";
export const zeroCommitSha = "0".repeat(40);

export type SpindleTriggerNsid =
  | typeof spindleTriggerPush
  | typeof spindleTriggerPullRequest
  | typeof spindleTriggerManual;

export type SpindleWorkflowStatus =
  | "blocked"
  | "pending"
  | "running"
  | "success"
  | "failed"
  | "timeout"
  | "cancelled";

export interface SpindleWorkflowView {
  id: string;
  status: SpindleWorkflowStatus;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface SpindleTriggerEvent {
  $type: SpindleTriggerNsid;
  ref?: string;
}

export interface SpindlePipelineView {
  id: string;
  repo: string;
  commit: string;
  createdAt: string;
  trigger: SpindleTriggerEvent;
  workflows: SpindleWorkflowView[];
}

export interface SpindleWorkflowDefinitionView {
  id: string;
  name: string;
  triggers: SpindleTriggerNsid[];
  source: {
    $type: typeof spindleFileSourceType;
    path: string;
    commit: string;
  };
}

export interface WorkflowBuildItem {
  id: string;
  attrPath: string;
  system: string;
  status: BuildStatus;
  createdAt: number;
  finishedAt: number | null;
}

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

export function sanitizeWorkflowId(raw: string): string {
  return raw.replaceAll("/", ":");
}

export function buildPipelineChannelKey(evaluationId: string): string {
  return `pipeline:${evaluationId}`;
}

export function isTerminalEvaluationStatus(status: EvaluationStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

function isTerminalBuildStatus(status: BuildStatus): boolean {
  return (
    status === "cached" ||
    status === "succeeded" ||
    status === "failed_build" ||
    status === "dependency_failed" ||
    status === "aborted_infra" ||
    status === "cancelled"
  );
}

export function buildWorkflowDefinitionView(commit: string): SpindleWorkflowDefinitionView {
  return {
    id: spindleVirtualWorkflowName,
    name: spindleVirtualWorkflowName,
    triggers: [spindleTriggerPush, spindleTriggerPullRequest, spindleTriggerManual],
    source: {
      $type: spindleFileSourceType,
      path: spindleVirtualWorkflowPath,
      commit,
    },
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

export function mapBuildStatusToWorkflowStatus(status: BuildStatus): SpindleWorkflowStatus {
  switch (status) {
    case "cached":
    case "succeeded":
      return "success";
    case "blocked":
      return "blocked";
    case "queued":
      return "pending";
    case "running":
      return "running";
    case "failed_build":
    case "aborted_infra":
    case "dependency_failed":
      return "failed";
    case "cancelled":
      return "cancelled";
  }
}

export function mapEvaluationStatusToWorkflowStatus(
  status: EvaluationStatus,
): SpindleWorkflowStatus {
  switch (status) {
    case "pending":
      return "pending";
    case "running":
      return "running";
    case "succeeded":
      return "success";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
  }
}

function mapBuildStatusToStepOutcome(
  status: BuildStatus,
): "success" | "failure" | "cancelled" | "skipped" | null {
  switch (status) {
    case "cached":
    case "succeeded":
      return "success";
    case "failed_build":
    case "aborted_infra":
    case "dependency_failed":
      return "failure";
    case "cancelled":
      return "cancelled";
    case "blocked":
    case "queued":
    case "running":
      return null;
  }
}

function mapEvalStatusToStepOutcome(
  status: EvaluationStatus,
): "success" | "failure" | "cancelled" | null {
  switch (status) {
    case "succeeded":
      return "success";
    case "failed":
      return "failure";
    case "cancelled":
      return "cancelled";
    case "pending":
    case "running":
      return null;
  }
}

const workflowStatusPriority: Record<SpindleWorkflowStatus, number> = {
  running: 7,
  pending: 6,
  blocked: 5,
  failed: 4,
  timeout: 3,
  cancelled: 2,
  success: 1,
};

function aggregateWorkflowStatus(builds: readonly WorkflowBuildItem[]): SpindleWorkflowStatus {
  let winner: SpindleWorkflowStatus = "success";
  let highestPriority = 0;
  for (const build of builds) {
    const mapped = mapBuildStatusToWorkflowStatus(build.status);
    const priority = workflowStatusPriority[mapped];
    if (priority > highestPriority) {
      highestPriority = priority;
      winner = mapped;
    }
  }
  return winner;
}

export function mapEvaluationToPipelineTrigger(
  bindings: readonly EvalBinding[],
  gitRef: string | null,
): SpindleTriggerEvent {
  const hasPull = bindings.some(
    (entry) =>
      (entry.platform === "tangled" &&
        (entry.pullRkey !== null ||
          (entry.externalRef !== null && entry.externalRef.startsWith("pull_request:")))) ||
      (entry.platform === "github" && entry.prNumber !== null),
  );
  if (hasPull) {
    return { $type: spindleTriggerPullRequest, ...(gitRef ? { ref: gitRef } : {}) };
  }
  const hasManual = bindings.some(
    (entry) =>
      entry.externalRef === "manual" ||
      (entry.externalRef !== null && entry.externalRef.startsWith("manual:")),
  );
  if (hasManual) {
    return { $type: spindleTriggerManual, ...(gitRef ? { ref: gitRef } : {}) };
  }
  return { $type: spindleTriggerPush, ...(gitRef ? { ref: gitRef } : {}) };
}

export interface WorkflowStepAssignment {
  workflowId: string;
  step: number;
  build: WorkflowBuildItem;
}

export interface AssignedWorkflowPlan {
  collapsed: boolean;
  workflows: SpindleWorkflowView[];
  stepByBuildId: Map<string, WorkflowStepAssignment>;
  buildsByWorkflowId: Map<string, WorkflowStepAssignment[]>;
}

export function assignWorkflowsAndSteps(
  builds: readonly WorkflowBuildItem[],
): AssignedWorkflowPlan {
  const stepByBuildId = new Map<string, WorkflowStepAssignment>();
  const buildsByWorkflowId = new Map<string, WorkflowStepAssignment[]>();
  const workflows: SpindleWorkflowView[] = [];
  if (builds.length === 0) {
    return { collapsed: false, workflows, stepByBuildId, buildsByWorkflowId };
  }

  const sortedBuilds = [...builds].toSorted((left, right) => {
    const byAttr = left.attrPath.localeCompare(right.attrPath);
    if (byAttr !== 0) {
      return byAttr;
    }
    const bySystem = left.system.localeCompare(right.system);
    if (bySystem !== 0) {
      return bySystem;
    }
    return left.id.localeCompare(right.id);
  });

  if (sortedBuilds.length <= spindleCollapsedBuildThreshold) {
    const systemsByAttr = new Map<string, Set<string>>();
    for (const build of sortedBuilds) {
      const seen = systemsByAttr.get(build.attrPath) ?? new Set<string>();
      seen.add(build.system);
      systemsByAttr.set(build.attrPath, seen);
    }
    for (let index = 0; index < sortedBuilds.length; index += 1) {
      const build = sortedBuilds[index]!;
      const hasCollision = (systemsByAttr.get(build.attrPath)?.size ?? 0) > 1;
      const rawId = hasCollision ? `${build.system}:${build.attrPath}` : build.attrPath;
      const workflowId = sanitizeWorkflowId(rawId);
      const assignment: WorkflowStepAssignment = {
        workflowId,
        step: index + 1,
        build,
      };
      stepByBuildId.set(build.id, assignment);
      const group = buildsByWorkflowId.get(workflowId) ?? [];
      group.push(assignment);
      buildsByWorkflowId.set(workflowId, group);
      workflows.push({
        id: workflowId,
        status: mapBuildStatusToWorkflowStatus(build.status),
        startedAt: new Date(build.createdAt).toISOString(),
        ...(build.finishedAt !== null
          ? { finishedAt: new Date(build.finishedAt).toISOString() }
          : {}),
      });
    }
    return { collapsed: false, workflows, stepByBuildId, buildsByWorkflowId };
  }

  const bySystem = new Map<string, WorkflowBuildItem[]>();
  for (const build of sortedBuilds) {
    const group = bySystem.get(build.system) ?? [];
    group.push(build);
    bySystem.set(build.system, group);
  }
  for (const [system, group] of [...bySystem.entries()].toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const workflowId = sanitizeWorkflowId(system);
    const assignments: WorkflowStepAssignment[] = [];
    let earliestStart = Number.POSITIVE_INFINITY;
    let latestFinish = 0;
    let allFinished = true;
    for (let index = 0; index < group.length; index += 1) {
      const build = group[index]!;
      const assignment: WorkflowStepAssignment = {
        workflowId,
        step: index + 1,
        build,
      };
      assignments.push(assignment);
      stepByBuildId.set(build.id, assignment);
      if (build.createdAt < earliestStart) {
        earliestStart = build.createdAt;
      }
      if (build.finishedAt === null) {
        allFinished = false;
      } else if (build.finishedAt > latestFinish) {
        latestFinish = build.finishedAt;
      }
    }
    buildsByWorkflowId.set(workflowId, assignments);
    workflows.push({
      id: workflowId,
      status: aggregateWorkflowStatus(group),
      ...(Number.isFinite(earliestStart)
        ? { startedAt: new Date(earliestStart).toISOString() }
        : {}),
      ...(allFinished && latestFinish > 0
        ? { finishedAt: new Date(latestFinish).toISOString() }
        : {}),
    });
  }
  return { collapsed: true, workflows, stepByBuildId, buildsByWorkflowId };
}

export function resolvePipelineRepoDid(params: {
  project: Pick<Project, "slug" | "repoDid">;
  bindings: readonly EvalBinding[];
}): string {
  if (params.project.repoDid) {
    return params.project.repoDid;
  }
  const tangledBinding = params.bindings.find(
    (entry) => entry.platform === "tangled" && entry.repoDid !== null,
  );
  if (tangledBinding?.platform === "tangled" && tangledBinding.repoDid) {
    return tangledBinding.repoDid;
  }
  return parseSlugToRepo(params.project.slug).did;
}

export function mapEvaluationToPipelineView(params: {
  evaluation: Evaluation;
  project: Pick<Project, "slug" | "repoDid">;
  bindings: readonly EvalBinding[];
  builds?: readonly WorkflowBuildItem[];
  preCollapsedWorkflows?: readonly SpindleWorkflowView[];
}): SpindlePipelineView {
  const computedWorkflows =
    params.preCollapsedWorkflows ?? assignWorkflowsAndSteps(params.builds ?? []).workflows;
  const workflows: SpindleWorkflowView[] =
    computedWorkflows.length > 0
      ? [...computedWorkflows]
      : [
          {
            id: spindleVirtualWorkflowName,
            status: mapEvaluationStatusToWorkflowStatus(params.evaluation.status),
            startedAt: new Date(params.evaluation.startedAt).toISOString(),
            ...(params.evaluation.finishedAt !== null
              ? { finishedAt: new Date(params.evaluation.finishedAt).toISOString() }
              : {}),
            ...(params.evaluation.evalError ? { error: params.evaluation.evalError } : {}),
          },
        ];
  return {
    id: params.evaluation.id,
    repo: resolvePipelineRepoDid({ project: params.project, bindings: params.bindings }),
    commit: params.evaluation.commitSha,
    createdAt: new Date(params.evaluation.createdAt).toISOString(),
    trigger: mapEvaluationToPipelineTrigger(params.bindings, params.evaluation.gitRef),
    workflows,
  };
}

export function filterWorkflowBuilds(
  plan: AssignedWorkflowPlan,
  workflowFilters: readonly string[],
): WorkflowStepAssignment[] {
  const all = [...plan.stepByBuildId.values()];
  if (workflowFilters.length === 0) {
    return all;
  }
  const wanted = new Set(workflowFilters);
  return all.filter(
    (entry) =>
      wanted.has(entry.workflowId) ||
      wanted.has(entry.build.attrPath) ||
      wanted.has(entry.build.system) ||
      wanted.has(entry.build.id),
  );
}

export function buildLogBackfillCborFrames(params: {
  evaluationId: string;
  evaluationStatus: EvaluationStatus;
  evalError: string | null;
  startedAt: number;
  finishedAt: number | null;
  plan: AssignedWorkflowPlan;
  totalBuildCount: number;
  matchedAssignments: readonly WorkflowStepAssignment[];
  chunks: readonly LogChunkRecord[];
  publicBaseUrl: string;
  isTerminal: boolean;
}): Uint8Array<ArrayBuffer>[] {
  const frames: Uint8Array<ArrayBuffer>[] = [];
  const startTimeIso = new Date(params.startedAt).toISOString();
  const finishTimeIso = new Date(params.finishedAt ?? params.startedAt).toISOString();
  const defaultWorkflow = params.matchedAssignments[0]?.workflowId ?? spindleVirtualWorkflowName;

  if (params.totalBuildCount > spindleCollapsedBuildThreshold) {
    const linkMessage = `Collapsed ${params.totalBuildCount} builds by system. Full details: ${params.publicBaseUrl}/eval/${params.evaluationId}\n`;
    frames.push(
      encodeAtprotoEventFrame(
        { op: 1, t: "#control" },
        {
          workflow: defaultWorkflow,
          step: 0,
          status: "start",
          kind: "system",
          content: linkMessage,
          time: startTimeIso,
        },
      ),
    );
    frames.push(
      encodeAtprotoEventFrame(
        { op: 1, t: "#data" },
        {
          workflow: defaultWorkflow,
          step: 0,
          content: linkMessage,
          time: startTimeIso,
        },
      ),
    );
    frames.push(
      encodeAtprotoEventFrame(
        { op: 1, t: "#control" },
        {
          workflow: defaultWorkflow,
          step: 0,
          status: "end",
          kind: "system",
          outcome: "success",
          time: startTimeIso,
        },
      ),
    );
  }

  if (params.totalBuildCount === 0) {
    frames.push(
      encodeAtprotoEventFrame(
        { op: 1, t: "#control" },
        {
          workflow: spindleVirtualWorkflowName,
          step: 1,
          status: "start",
          kind: "system",
          time: startTimeIso,
        },
      ),
    );
    if (params.evalError) {
      frames.push(
        encodeAtprotoEventFrame(
          { op: 1, t: "#data" },
          {
            workflow: spindleVirtualWorkflowName,
            step: 1,
            content: `${params.evalError}\n`,
            time: finishTimeIso,
          },
        ),
      );
    }
    if (params.isTerminal) {
      const outcome = mapEvalStatusToStepOutcome(params.evaluationStatus);
      frames.push(
        encodeAtprotoEventFrame(
          { op: 1, t: "#control" },
          {
            workflow: spindleVirtualWorkflowName,
            step: 1,
            status: "end",
            kind: "system",
            ...(outcome ? { outcome } : {}),
            time: finishTimeIso,
          },
        ),
      );
    }
    return frames;
  }

  const startedSteps = new Set<string>();
  const chunksByBuild = new Map<string, LogChunkRecord[]>();
  for (const chunk of params.chunks) {
    const group = chunksByBuild.get(chunk.buildId) ?? [];
    group.push(chunk);
    chunksByBuild.set(chunk.buildId, group);
  }

  for (const assignment of params.matchedAssignments) {
    const { workflowId, step, build } = assignment;
    const stepKey = `${workflowId}\0${step}`;
    if (!startedSteps.has(stepKey)) {
      startedSteps.add(stepKey);
      frames.push(
        encodeAtprotoEventFrame(
          { op: 1, t: "#control" },
          {
            workflow: workflowId,
            step,
            status: "start",
            kind: "user",
            command: build.attrPath,
            time: new Date(build.createdAt).toISOString(),
          },
        ),
      );
    }
    const buildChunks = chunksByBuild.get(build.id) ?? [];
    for (const chunk of buildChunks) {
      frames.push(
        encodeAtprotoEventFrame(
          { op: 1, t: "#data" },
          {
            workflow: workflowId,
            step,
            content: decodeUtf8(chunk.payload),
            time: new Date(chunk.createdAt).toISOString(),
          },
        ),
      );
    }
    if (isTerminalBuildStatus(build.status)) {
      const outcome = mapBuildStatusToStepOutcome(build.status);
      frames.push(
        encodeAtprotoEventFrame(
          { op: 1, t: "#control" },
          {
            workflow: workflowId,
            step,
            status: "end",
            kind: "user",
            ...(outcome ? { outcome } : {}),
            time: new Date(build.finishedAt ?? build.createdAt).toISOString(),
          },
        ),
      );
    }
  }
  return frames;
}
