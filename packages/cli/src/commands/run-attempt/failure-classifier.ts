import { classifyNixFailure, type FailureKind } from "@unici/shared";
import type { CgroupMetrics } from "../../metrics/cgroup.ts";

export function mapFailureKindToAttemptStatus(
  failureKind: FailureKind | null,
): "build_error" | "infra_error" {
  if (failureKind === null || failureKind === "drv_failed") {
    return "build_error";
  }
  return "infra_error";
}

export function classifyExecutionFailure(params: {
  metrics: CgroupMetrics | undefined;
  signal: string | null;
  exitCode: number | null;
  tailText: string;
}): FailureKind {
  if (params.metrics?.oomKilled === true || params.signal === "SIGKILL") {
    return "oom";
  }
  return classifyNixFailure(params.tailText, params.exitCode) ?? "drv_failed";
}

export function classifyEvalMessageFailure(errorText: string): FailureKind {
  return classifyNixFailure(errorText) ?? "drv_failed";
}

export function classifyUnexpectedFailure(tailText: string): FailureKind {
  return classifyNixFailure(tailText) ?? "dispatch_error";
}
