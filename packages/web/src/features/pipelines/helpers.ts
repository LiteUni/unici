import type { EvaluationStatus } from "@unici/shared";

export type PipelineStatusFilter = "all" | EvaluationStatus;

export interface PipelineFilter {
  q: string;
  status: PipelineStatusFilter;
}

export const pipelineStatusOptions: readonly { value: PipelineStatusFilter; label: string }[] = [
  { value: "all", label: "All statuses" },
  { value: "running", label: "Running" },
  { value: "pending", label: "Pending" },
  { value: "succeeded", label: "Succeeded" },
  { value: "failed", label: "Failed" },
  { value: "cancelled", label: "Cancelled" },
];

const validStatuses = new Set<string>(pipelineStatusOptions.map((option) => option.value));

function readSingleParam(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === "string") {
    return value[0];
  }
  return "";
}

export function parsePipelineFilter(search: Record<string, unknown>): PipelineFilter {
  const q = readSingleParam(search.q);
  const rawStatus = readSingleParam(search.status);
  const status: PipelineStatusFilter = validStatuses.has(rawStatus)
    ? (rawStatus as PipelineStatusFilter)
    : "all";
  return { q, status };
}

export function buildPipelineSearchParams(
  filter: PipelineFilter,
): Record<string, string | undefined> {
  return {
    q: filter.q.trim().length > 0 ? filter.q : undefined,
    status: filter.status !== "all" ? filter.status : undefined,
  };
}

export function hasActivePipelineFilter(filter: PipelineFilter): boolean {
  return filter.q.trim().length > 0 || filter.status !== "all";
}
