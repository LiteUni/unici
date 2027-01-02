import type {
  AttemptStatus,
  BuildStatus,
  EvalBinding,
  Evaluation,
  EvaluationStatus,
  FailureKind,
  Project,
  SpindlePipelineSummary,
  SpindleWorkflowStatus,
} from "@unici/shared";

export type { SpindleWorkflowStatus };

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

export interface WorkflowBuildOutputItem {
  name: string;
  outPath: string;
}

export interface WorkflowBuildAttemptItem {
  id: string;
  attemptNo: number;
  providerId: string | null;
  runnerName: string | null;
  status: AttemptStatus;
  failureKind: FailureKind | null;
  failureMessage: string | null;
  exitCode: number | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface WorkflowBuildItem {
  id: string;
  attrPath: string;
  system: string;
  status: BuildStatus;
  createdAt: number;
  finishedAt: number | null;
  drvPath?: string;
  nixName?: string;
  isCached?: boolean;
  error?: string | null;
  outputs?: readonly WorkflowBuildOutputItem[];
  attempts?: readonly WorkflowBuildAttemptItem[];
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

function summarizeWorkflowError(
  status: SpindleWorkflowStatus,
  builds: readonly WorkflowBuildItem[],
): string | undefined {
  if (status !== "failed") {
    return undefined;
  }
  for (const build of builds) {
    const explicit = build.error?.trim();
    if (explicit) {
      return explicit;
    }
    const latestAttempt = build.attempts?.[build.attempts.length - 1];
    const attemptErr = latestAttempt?.failureMessage?.trim() || latestAttempt?.failureKind?.trim();
    if (attemptErr) {
      return attemptErr;
    }
  }
  const failedBuild = builds.find(
    (build) =>
      build.status === "failed_build" ||
      build.status === "aborted_infra" ||
      build.status === "dependency_failed",
  );
  if (failedBuild) {
    return `Failed build: ${failedBuild.attrPath}`;
  }
  return undefined;
}

function buildWorkflowViewFromBuilds(
  workflowId: string,
  builds: readonly WorkflowBuildItem[],
): SpindleWorkflowView {
  let earliestStart = Number.POSITIVE_INFINITY;
  let latestFinish = 0;
  let allFinished = true;
  for (const build of builds) {
    if (build.createdAt < earliestStart) {
      earliestStart = build.createdAt;
    }
    if (build.finishedAt === null) {
      allFinished = false;
    } else if (build.finishedAt > latestFinish) {
      latestFinish = build.finishedAt;
    }
  }
  const status = aggregateWorkflowStatus(builds);
  const error = summarizeWorkflowError(status, builds);
  return {
    id: workflowId,
    status,
    ...(Number.isFinite(earliestStart) ? { startedAt: new Date(earliestStart).toISOString() } : {}),
    ...(allFinished && latestFinish > 0
      ? { finishedAt: new Date(latestFinish).toISOString() }
      : {}),
    ...(error !== undefined ? { error } : {}),
  };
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
    // Group by sanitized workflowId so step numbers stay 1-based per workflow and never emit duplicate workflow IDs
    const workflowOrder: string[] = [];
    for (const build of sortedBuilds) {
      const hasCollision = (systemsByAttr.get(build.attrPath)?.size ?? 0) > 1;
      const rawId = hasCollision ? `${build.system}:${build.attrPath}` : build.attrPath;
      const workflowId = sanitizeWorkflowId(rawId);
      let group = buildsByWorkflowId.get(workflowId);
      if (!group) {
        group = [];
        buildsByWorkflowId.set(workflowId, group);
        workflowOrder.push(workflowId);
      }
      const assignment: WorkflowStepAssignment = {
        workflowId,
        step: group.length + 1,
        build,
      };
      stepByBuildId.set(build.id, assignment);
      group.push(assignment);
    }
    for (const workflowId of workflowOrder) {
      const group = buildsByWorkflowId.get(workflowId)!;
      workflows.push(
        buildWorkflowViewFromBuilds(
          workflowId,
          group.map((entry) => entry.build),
        ),
      );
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
    for (let index = 0; index < group.length; index += 1) {
      const build = group[index]!;
      const assignment: WorkflowStepAssignment = {
        workflowId,
        step: index + 1,
        build,
      };
      assignments.push(assignment);
      stepByBuildId.set(build.id, assignment);
    }
    buildsByWorkflowId.set(workflowId, assignments);
    workflows.push(buildWorkflowViewFromBuilds(workflowId, group));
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
      ? computedWorkflows.map((workflow) =>
          workflow.status === "failed" && !workflow.error && params.evaluation.evalError
            ? { ...workflow, error: params.evaluation.evalError }
            : workflow,
        )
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
