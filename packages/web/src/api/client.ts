import {
  uiBuildDetailResponseSchema,
  uiBuildLogsResponseSchema,
  uiEvaluationDetailResponseSchema,
  uiInfrastructureResponseSchema,
  uiJobHistoryResponseSchema,
  uiJobsetDetailResponseSchema,
  uiJobsetEvalsResponseSchema,
  uiOverviewResponseSchema,
  uiPipelinesResponseSchema,
  uiProjectDetailResponseSchema,
  uiProjectsResponseSchema,
  type UiBuildDetailResponse,
  type UiBuildLogsResponse,
  type UiEvaluationDetailResponse,
  type UiInfrastructureResponse,
  type UiJobHistoryResponse,
  type UiJobsetDetailResponse,
  type UiJobsetEvalsResponse,
  type UiOverviewResponse,
  type UiPipelinesResponse,
  type UiProjectDetailResponse,
  type UiProjectsResponse,
} from "@unici/shared";
import * as v from "valibot";

export class ApiError extends Error {
  readonly status: number;
  readonly path: string;

  constructor(status: number, message: string, path: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.path = path;
  }
}

export function encodePathSegment(segment: string): string {
  return encodeURIComponent(segment);
}

export function encodeJobPath(attrPath: string): string {
  return encodeURIComponent(attrPath);
}

export function buildQueryString(
  params: Record<string, string | number | boolean | null | undefined>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") {
      continue;
    }
    search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded.length > 0 ? `?${encoded}` : "";
}

async function readErrorMessage(response: Response): Promise<string> {
  const fallback = response.statusText || `Request failed with status ${response.status}`;
  try {
    const body = (await response.json()) as { error?: unknown; message?: unknown };
    if (typeof body.message === "string" && body.message.trim().length > 0) {
      return body.message;
    }
    if (typeof body.error === "string" && body.error.trim().length > 0) {
      return body.error;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

async function requestJson<TSchema extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>>(
  path: string,
  schema: TSchema,
  signal?: AbortSignal,
): Promise<v.InferOutput<TSchema>> {
  const response = await fetch(path, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal,
  });
  if (!response.ok) {
    const message = await readErrorMessage(response);
    throw new ApiError(response.status, message, path);
  }
  const payload: unknown = await response.json();
  const parsed = v.safeParse(schema, payload);
  if (!parsed.success) {
    const firstIssue = parsed.issues[0];
    throw new ApiError(
      502,
      `Unexpected API response shape: ${firstIssue?.message ?? "validation failed"}`,
      path,
    );
  }
  return parsed.output;
}

export function fetchOverview(signal?: AbortSignal): Promise<UiOverviewResponse> {
  return requestJson("/api/v1/ui/overview", uiOverviewResponseSchema, signal);
}

export function fetchProjects(signal?: AbortSignal): Promise<UiProjectsResponse> {
  return requestJson("/api/v1/ui/projects", uiProjectsResponseSchema, signal);
}

export function fetchProjectDetail(
  projectSlug: string,
  signal?: AbortSignal,
): Promise<UiProjectDetailResponse> {
  return requestJson(
    `/api/v1/ui/projects/${encodePathSegment(projectSlug)}`,
    uiProjectDetailResponseSchema,
    signal,
  );
}

export interface JobsetFilterQuery {
  q?: string;
  system?: string;
  status?: string;
}

export function fetchJobsetDetail(
  projectSlug: string,
  jobsetName: string,
  filter: JobsetFilterQuery = {},
  signal?: AbortSignal,
): Promise<UiJobsetDetailResponse> {
  const qs = buildQueryString({
    q: filter.q,
    system: filter.system,
    status: filter.status && filter.status !== "all" ? filter.status : undefined,
  });
  return requestJson(
    `/api/v1/ui/jobsets/${encodePathSegment(projectSlug)}/${encodePathSegment(jobsetName)}${qs}`,
    uiJobsetDetailResponseSchema,
    signal,
  );
}

export function fetchJobsetEvals(
  projectSlug: string,
  jobsetName: string,
  params: { limit?: number; cursor?: string | null } = {},
  signal?: AbortSignal,
): Promise<UiJobsetEvalsResponse> {
  const qs = buildQueryString({
    limit: params.limit,
    cursor: params.cursor,
  });
  return requestJson(
    `/api/v1/ui/jobsets/${encodePathSegment(projectSlug)}/${encodePathSegment(jobsetName)}/evals${qs}`,
    uiJobsetEvalsResponseSchema,
    signal,
  );
}

export function fetchEvaluationDetail(
  id: string,
  signal?: AbortSignal,
): Promise<UiEvaluationDetailResponse> {
  return requestJson(
    `/api/v1/ui/evals/${encodePathSegment(id)}`,
    uiEvaluationDetailResponseSchema,
    signal,
  );
}

export function fetchBuildDetail(
  id: string,
  options: { allLogs?: boolean } = {},
  signal?: AbortSignal,
): Promise<UiBuildDetailResponse> {
  const qs = buildQueryString({ logs: options.allLogs ? "all" : undefined });
  return requestJson(
    `/api/v1/ui/builds/${encodePathSegment(id)}${qs}`,
    uiBuildDetailResponseSchema,
    signal,
  );
}

export function fetchBuildLogs(
  id: string,
  params: { afterId?: number; limit?: number } = {},
  signal?: AbortSignal,
): Promise<UiBuildLogsResponse> {
  const qs = buildQueryString({
    afterId: params.afterId,
    limit: params.limit,
  });
  return requestJson(
    `/api/v1/ui/builds/${encodePathSegment(id)}/logs${qs}`,
    uiBuildLogsResponseSchema,
    signal,
  );
}

export function fetchJobHistory(
  projectSlug: string,
  jobsetName: string,
  attrPath: string,
  params: { system?: string } = {},
  signal?: AbortSignal,
): Promise<UiJobHistoryResponse> {
  const qs = buildQueryString({ system: params.system });
  return requestJson(
    `/api/v1/ui/jobs/${encodePathSegment(projectSlug)}/${encodePathSegment(jobsetName)}/${encodeJobPath(attrPath)}${qs}`,
    uiJobHistoryResponseSchema,
    signal,
  );
}

export function fetchPipelines(
  params: { q?: string; status?: string; limit?: number; cursor?: string | null } = {},
  signal?: AbortSignal,
): Promise<UiPipelinesResponse> {
  const qs = buildQueryString({
    q: params.q,
    status: params.status && params.status !== "all" ? params.status : undefined,
    limit: params.limit,
    cursor: params.cursor,
  });
  return requestJson(`/api/v1/ui/pipelines${qs}`, uiPipelinesResponseSchema, signal);
}

export function fetchInfrastructure(signal?: AbortSignal): Promise<UiInfrastructureResponse> {
  return requestJson("/api/v1/ui/infrastructure", uiInfrastructureResponseSchema, signal);
}

export function hydraJsonUrl(pathname: string, search = ""): string | null {
  const supportsHydra =
    pathname === "/" ||
    pathname.startsWith("/project/") ||
    pathname.startsWith("/jobset/") ||
    pathname.startsWith("/eval/") ||
    pathname.startsWith("/build/") ||
    pathname.startsWith("/job/");
  if (!supportsHydra) {
    return null;
  }
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  params.set("format", "json");
  return `${pathname}?${params.toString()}`;
}
