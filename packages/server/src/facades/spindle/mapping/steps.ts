import {
  decodeUtf8,
  type AttemptStatus,
  type BuildStatus,
  type EvaluationStatus,
} from "@unici/shared";
import { encodeAtprotoEventFrame } from "../../../crypto/cbor.ts";
import type { LogChunkRecord } from "../../../db/mappers.ts";
import { splitLogChunkLines } from "../../../do/log-stream.ts";
import type { HydratedGitHubActionsJob } from "../../github-actions-logs.ts";
import {
  spindleCollapsedBuildThreshold,
  spindleVirtualWorkflowName,
  type AssignedWorkflowPlan,
  type WorkflowBuildAttemptItem,
  type WorkflowBuildItem,
  type WorkflowStepAssignment,
} from "./workflows.ts";

export const maxBackfillLines = 4_000;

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

function mapBuildStatusToStepOutcome(status: BuildStatus): "success" | "failed" | null {
  switch (status) {
    case "cached":
    case "succeeded":
      return "success";
    case "failed_build":
    case "aborted_infra":
    case "dependency_failed":
    case "cancelled":
      return "failed";
    case "blocked":
    case "queued":
    case "running":
      return null;
  }
}

function mapEvalStatusToStepOutcome(status: EvaluationStatus): "success" | "failed" | null {
  switch (status) {
    case "succeeded":
      return "success";
    case "failed":
    case "cancelled":
      return "failed";
    case "pending":
    case "running":
      return null;
  }
}

function formatBuildStatusLabel(status: BuildStatus): string {
  switch (status) {
    case "cached":
      return "Cached (binary cache hit)";
    case "succeeded":
      return "Succeeded";
    case "failed_build":
      return "Build failed";
    case "dependency_failed":
      return "Dependency failed";
    case "aborted_infra":
      return "Aborted (infrastructure error)";
    case "cancelled":
      return "Cancelled";
    case "blocked":
      return "Blocked (waiting on dependencies)";
    case "queued":
      return "Queued";
    case "running":
      return "Running";
  }
}

function mapAttemptStatusToStepOutcome(status: AttemptStatus): "success" | "failed" | null {
  switch (status) {
    case "succeeded":
      return "success";
    case "build_error":
    case "infra_error":
    case "cancelled":
      return "failed";
    case "dispatched":
    case "running":
      return null;
  }
}

function resolveBuildStepTitle(params: {
  build: WorkflowBuildItem;
  collapsed: boolean;
  chunkCount: number;
}): { content: string; command: string } {
  const { build, collapsed, chunkCount } = params;
  const isNixDrv = build.drvPath?.startsWith("/nix/store/") ?? false;
  const command = isNixDrv && build.drvPath ? `nix build '${build.drvPath}^*'` : build.attrPath;
  const isCachedOnly =
    build.status === "cached" ||
    (build.isCached === true && chunkCount === 0 && (build.attempts?.length ?? 0) === 0);
  if (collapsed) {
    return {
      content: isCachedOnly ? `${build.attrPath} (cached)` : build.attrPath,
      command,
    };
  }
  const label = build.nixName ?? build.attrPath;
  if (isNixDrv) {
    return {
      content: isCachedOnly
        ? `Substitute ${label} (${build.system})`
        : `Build ${label} (${build.system})`,
      command,
    };
  }
  if (build.drvPath?.startsWith("fallback:gha:")) {
    return {
      content: `Fallback build · ${build.attrPath} (${build.system})`,
      command,
    };
  }
  return {
    content: `Run ${build.attrPath} (${build.system})`,
    command,
  };
}

function buildDiagnosticSummaryLines(params: {
  build: WorkflowBuildItem;
  publicBaseUrl: string;
  attempt?: WorkflowBuildAttemptItem;
}): Array<{ content: string; stream: "stdout" | "stderr" }> {
  const { build, publicBaseUrl, attempt } = params;
  const lines: Array<{ content: string; stream: "stdout" | "stderr" }> = [];
  const statusLabel = attempt
    ? `${attempt.status} (${formatBuildStatusLabel(build.status)})`
    : formatBuildStatusLabel(build.status);
  lines.push({ content: `Status: ${statusLabel}`, stream: "stdout" });
  lines.push({ content: `System: ${build.system}`, stream: "stdout" });
  if (build.drvPath?.startsWith("/nix/store/")) {
    lines.push({ content: `Derivation: ${build.drvPath}`, stream: "stdout" });
  }
  const runnerLabel = attempt
    ? [attempt.providerId, attempt.runnerName].filter(Boolean).join(" / ")
    : (() => {
        const latest = build.attempts?.[build.attempts.length - 1];
        return latest ? [latest.providerId, latest.runnerName].filter(Boolean).join(" / ") : "";
      })();
  if (runnerLabel.length > 0) {
    lines.push({ content: `Runner: ${runnerLabel}`, stream: "stdout" });
  }
  if (attempt?.exitCode !== null && attempt?.exitCode !== undefined) {
    lines.push({ content: `Exit code: ${attempt.exitCode}`, stream: "stdout" });
  }
  for (const output of build.outputs ?? []) {
    lines.push({ content: `Output (${output.name}): ${output.outPath}`, stream: "stdout" });
  }
  const errorText =
    attempt?.failureMessage?.trim() || attempt?.failureKind?.trim() || build.error?.trim() || null;
  if (errorText) {
    lines.push({ content: `\x1b[31mError: ${errorText}\x1b[0m`, stream: "stderr" });
  }
  lines.push({ content: `Build details: ${publicBaseUrl}/build/${build.id}`, stream: "stdout" });
  return lines;
}

function buildTerminalFooterLines(params: {
  build: WorkflowBuildItem;
  evalError: string | null;
}): Array<{ content: string; stream: "stdout" | "stderr" }> {
  const { build, evalError } = params;
  const lines: Array<{ content: string; stream: "stdout" | "stderr" }> = [];
  if (build.drvPath?.startsWith("/nix/store/")) {
    for (const output of build.outputs ?? []) {
      lines.push({ content: `Output (${output.name}): ${output.outPath}`, stream: "stdout" });
    }
  }
  if (
    build.status === "failed_build" ||
    build.status === "aborted_infra" ||
    build.status === "dependency_failed"
  ) {
    const errorText = build.error?.trim() || evalError?.trim();
    if (errorText) {
      lines.push({ content: `\x1b[31mError: ${errorText}\x1b[0m`, stream: "stderr" });
    }
  }
  return lines;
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
  hydratedGitHubJobs?: ReadonlyMap<string, HydratedGitHubActionsJob>;
}): Uint8Array<ArrayBuffer>[] {
  const frames: Uint8Array<ArrayBuffer>[] = [];
  const startTimeIso = new Date(params.startedAt).toISOString();
  const finishTimeIso = new Date(params.finishedAt ?? params.startedAt).toISOString();
  const defaultWorkflow = params.matchedAssignments[0]?.workflowId ?? spindleVirtualWorkflowName;
  let emittedLines = 0;
  let backfillTruncated = false;

  const pushControl = (payload: {
    workflow: string;
    step: number;
    status: "start" | "end";
    kind: "user" | "system";
    content: string;
    command?: string;
    outcome?: "success" | "failed";
    time: string;
  }): void => {
    frames.push(
      encodeAtprotoEventFrame(
        { op: 1, t: "#control" },
        {
          workflow: payload.workflow,
          step: payload.step,
          status: payload.status,
          kind: payload.kind,
          content: payload.content,
          ...(payload.command ? { command: payload.command } : {}),
          ...(payload.outcome !== undefined ? { outcome: payload.outcome } : {}),
          time: payload.time,
        },
      ),
    );
  };

  const pushDataLine = (payload: {
    workflow: string;
    step: number;
    content: string;
    stream: "stdout" | "stderr";
    time: string;
    truncateUrl?: string;
  }): boolean => {
    if (emittedLines >= maxBackfillLines) {
      if (!backfillTruncated) {
        backfillTruncated = true;
        const suffix = payload.truncateUrl ? ` — full log: ${payload.truncateUrl}` : "";
        frames.push(
          encodeAtprotoEventFrame(
            { op: 1, t: "#data" },
            {
              workflow: payload.workflow,
              step: payload.step,
              content: `\x1b[2m… (truncated after ${maxBackfillLines} lines${suffix})\x1b[0m`,
              stream: "stdout",
              time: payload.time,
            },
          ),
        );
      }
      return false;
    }
    frames.push(
      encodeAtprotoEventFrame(
        { op: 1, t: "#data" },
        {
          workflow: payload.workflow,
          step: payload.step,
          content: payload.content,
          stream: payload.stream,
          time: payload.time,
        },
      ),
    );
    emittedLines += 1;
    return true;
  };

  const emitChunkLines = (paramsChunk: {
    workflow: string;
    step: number;
    buildId: string;
    chunks: readonly LogChunkRecord[];
  }): boolean => {
    const truncateUrl = `${params.publicBaseUrl}/build/${paramsChunk.buildId}/log/raw`;
    for (const chunk of paramsChunk.chunks) {
      const stream = chunk.stream === "stderr" ? "stderr" : "stdout";
      const time = new Date(chunk.createdAt).toISOString();
      const lines = splitLogChunkLines(decodeUtf8(chunk.payload));
      for (const line of lines) {
        if (
          !pushDataLine({
            workflow: paramsChunk.workflow,
            step: paramsChunk.step,
            content: line,
            stream,
            time,
            truncateUrl,
          })
        ) {
          return true;
        }
      }
    }
    return false;
  };

  if (params.totalBuildCount > spindleCollapsedBuildThreshold) {
    let succeededCount = 0;
    let cachedCount = 0;
    let failedCount = 0;
    let activeCount = 0;
    for (const entry of params.matchedAssignments) {
      const status = entry.build.status;
      if (status === "cached") {
        cachedCount += 1;
      } else if (status === "succeeded") {
        succeededCount += 1;
      } else if (
        status === "failed_build" ||
        status === "aborted_infra" ||
        status === "dependency_failed" ||
        status === "cancelled"
      ) {
        failedCount += 1;
      } else {
        activeCount += 1;
      }
    }
    const summaryTitle = `Evaluation summary (${params.matchedAssignments.length} of ${params.totalBuildCount} derivations)`;
    pushControl({
      workflow: defaultWorkflow,
      step: 0,
      status: "start",
      kind: "system",
      content: summaryTitle,
      time: startTimeIso,
    });
    pushDataLine({
      workflow: defaultWorkflow,
      step: 0,
      content: `Succeeded: ${succeededCount} | Cached: ${cachedCount} | Failed: ${failedCount} | Active: ${activeCount}`,
      stream: "stdout",
      time: startTimeIso,
    });
    pushDataLine({
      workflow: defaultWorkflow,
      step: 0,
      content: `Full evaluation matrix: ${params.publicBaseUrl}/eval/${params.evaluationId}`,
      stream: "stdout",
      time: startTimeIso,
    });
    pushControl({
      workflow: defaultWorkflow,
      step: 0,
      status: "end",
      kind: "system",
      content: summaryTitle,
      outcome: failedCount > 0 ? "failed" : "success",
      time: startTimeIso,
    });
  }

  if (params.totalBuildCount === 0) {
    const title = params.evalError ? "Evaluate Nix flake" : "Initialize pipeline";
    pushControl({
      workflow: spindleVirtualWorkflowName,
      step: 1,
      status: "start",
      kind: "system",
      content: title,
      time: startTimeIso,
    });
    if (params.evalError) {
      for (const line of splitLogChunkLines(params.evalError)) {
        pushDataLine({
          workflow: spindleVirtualWorkflowName,
          step: 1,
          content: line,
          stream: "stderr",
          time: finishTimeIso,
        });
      }
    } else {
      pushDataLine({
        workflow: spindleVirtualWorkflowName,
        step: 1,
        content: `Evaluation status: ${params.evaluationStatus}`,
        stream: "stdout",
        time: finishTimeIso,
      });
    }
    pushDataLine({
      workflow: spindleVirtualWorkflowName,
      step: 1,
      content: `Evaluation details: ${params.publicBaseUrl}/eval/${params.evaluationId}`,
      stream: "stdout",
      time: finishTimeIso,
    });
    if (params.isTerminal) {
      const outcome = mapEvalStatusToStepOutcome(params.evaluationStatus);
      pushControl({
        workflow: spindleVirtualWorkflowName,
        step: 1,
        status: "end",
        kind: "system",
        content: title,
        ...(outcome ? { outcome } : {}),
        time: finishTimeIso,
      });
    }
    return frames;
  }

  const chunksByBuild = new Map<string, LogChunkRecord[]>();
  for (const chunk of params.chunks) {
    const group = chunksByBuild.get(chunk.buildId) ?? [];
    group.push(chunk);
    chunksByBuild.set(chunk.buildId, group);
  }

  for (const assignment of params.matchedAssignments) {
    const { workflowId, step, build } = assignment;
    const buildChunks = chunksByBuild.get(build.id) ?? [];
    const hydratedJob =
      buildChunks.length === 0 ? params.hydratedGitHubJobs?.get(build.id) : undefined;

    if (hydratedJob && hydratedJob.steps.length > 0 && !params.plan.collapsed) {
      for (let i = 0; i < hydratedJob.steps.length; i += 1) {
        const hydratedStep = hydratedJob.steps[i]!;
        const stepNumber = i + 1;
        pushControl({
          workflow: workflowId,
          step: stepNumber,
          status: "start",
          kind: hydratedStep.kind,
          content: hydratedStep.name,
          ...(hydratedStep.command ? { command: hydratedStep.command } : {}),
          time: hydratedStep.startedAtIso,
        });
        for (const line of hydratedStep.lines) {
          if (
            !pushDataLine({
              workflow: workflowId,
              step: stepNumber,
              content: line.content,
              stream: line.stream,
              time: line.timeIso,
            })
          ) {
            break;
          }
        }
        if (hydratedStep.status === "completed") {
          pushControl({
            workflow: workflowId,
            step: stepNumber,
            status: "end",
            kind: hydratedStep.kind,
            content: hydratedStep.name,
            ...(hydratedStep.outcome ? { outcome: hydratedStep.outcome } : {}),
            time: hydratedStep.finishedAtIso ?? hydratedStep.startedAtIso,
          });
        }
      }
      continue;
    }

    const attempts = build.attempts ?? [];
    if (!params.plan.collapsed && attempts.length > 1) {
      const sortedAttempts = [...attempts].toSorted((a, b) => a.attemptNo - b.attemptNo);
      const chunksByAttempt = new Map<string, LogChunkRecord[]>();
      const latestAttempt = sortedAttempts[sortedAttempts.length - 1]!;
      for (const chunk of buildChunks) {
        const key = chunk.attemptId ?? latestAttempt.id;
        const group = chunksByAttempt.get(key) ?? [];
        group.push(chunk);
        chunksByAttempt.set(key, group);
      }
      for (let i = 0; i < sortedAttempts.length; i += 1) {
        const attempt = sortedAttempts[i]!;
        const stepNumber = i + 1;
        const runner =
          [attempt.providerId, attempt.runnerName].filter(Boolean).join(" / ") || "runner";
        const suffix =
          attempt.failureKind && attempt.status !== "succeeded" ? ` (${attempt.failureKind})` : "";
        const title = `Attempt #${attempt.attemptNo} · ${runner}${suffix}`;
        const startIso = new Date(attempt.startedAt).toISOString();
        pushControl({
          workflow: workflowId,
          step: stepNumber,
          status: "start",
          kind: "user",
          content: title,
          command: build.drvPath?.startsWith("/nix/store/")
            ? `nix build '${build.drvPath}^*'`
            : build.attrPath,
          time: startIso,
        });
        const outcome = mapAttemptStatusToStepOutcome(attempt.status);
        const attemptChunks = chunksByAttempt.get(attempt.id) ?? [];
        if (attemptChunks.length > 0) {
          const capped = emitChunkLines({
            workflow: workflowId,
            step: stepNumber,
            buildId: build.id,
            chunks: attemptChunks,
          });
          if (!capped && outcome === "failed") {
            const errorText = attempt.failureMessage?.trim() || attempt.failureKind?.trim();
            if (errorText) {
              pushDataLine({
                workflow: workflowId,
                step: stepNumber,
                content: `\x1b[31mError: ${errorText}\x1b[0m`,
                stream: "stderr",
                time: new Date(attempt.finishedAt ?? attempt.startedAt).toISOString(),
              });
            }
          }
        } else {
          for (const line of buildDiagnosticSummaryLines({
            build,
            publicBaseUrl: params.publicBaseUrl,
            attempt,
          })) {
            pushDataLine({
              workflow: workflowId,
              step: stepNumber,
              content: line.content,
              stream: line.stream,
              time: startIso,
            });
          }
        }
        if (outcome !== null) {
          pushControl({
            workflow: workflowId,
            step: stepNumber,
            status: "end",
            kind: "user",
            content: title,
            outcome,
            time: new Date(attempt.finishedAt ?? attempt.startedAt).toISOString(),
          });
        }
      }
      continue;
    }

    const { content: stepTitle, command } = resolveBuildStepTitle({
      build,
      collapsed: params.plan.collapsed,
      chunkCount: buildChunks.length,
    });
    const buildStartIso = new Date(build.createdAt).toISOString();
    const buildFinishIso = new Date(build.finishedAt ?? build.createdAt).toISOString();
    pushControl({
      workflow: workflowId,
      step,
      status: "start",
      kind: "user",
      content: stepTitle,
      command,
      time: buildStartIso,
    });

    if (buildChunks.length > 0) {
      const capped = emitChunkLines({
        workflow: workflowId,
        step,
        buildId: build.id,
        chunks: buildChunks,
      });
      if (!capped && isTerminalBuildStatus(build.status)) {
        for (const footerLine of buildTerminalFooterLines({ build, evalError: params.evalError })) {
          pushDataLine({
            workflow: workflowId,
            step,
            content: footerLine.content,
            stream: footerLine.stream,
            time: buildFinishIso,
          });
        }
      }
    } else {
      for (const summaryLine of buildDiagnosticSummaryLines({
        build,
        publicBaseUrl: params.publicBaseUrl,
      })) {
        pushDataLine({
          workflow: workflowId,
          step,
          content: summaryLine.content,
          stream: summaryLine.stream,
          time: buildFinishIso,
        });
      }
    }

    if (isTerminalBuildStatus(build.status)) {
      const outcome = mapBuildStatusToStepOutcome(build.status);
      pushControl({
        workflow: workflowId,
        step,
        status: "end",
        kind: "user",
        content: stepTitle,
        ...(outcome ? { outcome } : {}),
        time: buildFinishIso,
      });
    }
  }
  return frames;
}
