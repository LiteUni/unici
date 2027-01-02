import * as v from "valibot";
import type { Build, BuildStatus } from "../../shared/protocol.ts";
import { signGitHubAppJwt } from "../crypto/jwt.ts";
import { readBoundedBytes } from "../http/body.ts";
import {
  assertSafePathSegment,
  assertSafeRepoSlug,
  normalizeExternalApiBaseUrl,
  stripTrailingSlashes,
} from "../http/url.ts";

const defaultGitHubApiBaseUrl = "https://api.github.com";
const tokenRefreshSkewMs = 60_000;
const installationIdCacheTtlMs = 600_000;
const installationMissCacheTtlMs = 30_000;
const maxInstallationCacheEntries = 256;
const maxInstallationResponseBytes = 64 * 1024;
const maxCheckOutputTextChars = 60_000;
const maxGitHubContentBytes = 512 * 1024;
const textDecoder = new TextDecoder();
export const individualCheckRunThreshold = 15;

const installationTokenResponseSchema = v.object({
  token: v.pipe(v.string(), v.minLength(1)),
  expires_at: v.string(),
});

const repoInstallationResponseSchema = v.object({
  id: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

const checkRunAnnotationSchema = v.object({
  path: v.optional(v.string()),
  annotation_level: v.optional(v.string()),
  title: v.optional(v.nullable(v.string())),
  message: v.string(),
});
export type CheckRunAnnotation = v.InferOutput<typeof checkRunAnnotationSchema>;

const checkRunResponseSchema = v.object({
  id: v.number(),
  name: v.string(),
  html_url: v.optional(v.string()),
});

export interface GitHubAppTokenProvider {
  getInstallationToken(installationId: string): Promise<string>;
  resolveRepoInstallationId(repoFullName: string): Promise<string | null>;
  clearCache(): void;
}

export function createGitHubAppTokenProvider(params: {
  appId: string;
  privateKeyPem: string;
  apiBaseUrl?: string;
  allowInsecureLocalhost?: boolean;
  fetchImpl?: typeof fetch;
}): GitHubAppTokenProvider {
  const apiBaseUrl = normalizeExternalApiBaseUrl(
    params.apiBaseUrl ?? defaultGitHubApiBaseUrl,
    "github apiBaseUrl",
    { allowInsecureLocalhost: params.allowInsecureLocalhost },
  );
  const fetchImpl = params.fetchImpl ?? fetch;
  const cache = new Map<string, { token: string; expiresAtMs: number }>();
  const inflight = new Map<string, Promise<string>>();
  const installationCache = new Map<
    string,
    { installationId: string | null; expiresAtMs: number }
  >();
  const installationInflight = new Map<string, Promise<string | null>>();

  function recordInstallationCache(
    cacheKey: string,
    installationId: string | null,
    ttlMs: number,
  ): void {
    const nowMs = Date.now();
    if (installationCache.size >= maxInstallationCacheEntries) {
      for (const [key, entry] of installationCache) {
        if (entry.expiresAtMs <= nowMs) {
          installationCache.delete(key);
        }
      }
      if (installationCache.size >= maxInstallationCacheEntries) {
        const oldestKey = installationCache.keys().next().value;
        if (oldestKey !== undefined) {
          installationCache.delete(oldestKey);
        }
      }
    }
    installationCache.set(cacheKey, { installationId, expiresAtMs: nowMs + ttlMs });
  }

  async function mintToken(installationId: string): Promise<string> {
    const safeInstallationId = assertSafePathSegment(installationId, "github installationId");
    const appJwt = await signGitHubAppJwt({
      appId: params.appId,
      privateKeyPem: params.privateKeyPem,
    });
    const response = await fetchImpl(
      `${apiBaseUrl}/app/installations/${safeInstallationId}/access_tokens`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${appJwt}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "unici",
        },
      },
    );
    if (!response.ok) {
      throw new Error(`GitHub installation token request failed: HTTP ${response.status}`);
    }
    const parsed = v.parse(installationTokenResponseSchema, await response.json());
    const expiresAtMs = Date.parse(parsed.expires_at);
    if (Number.isFinite(expiresAtMs)) {
      cache.set(installationId, { token: parsed.token, expiresAtMs });
    }
    return parsed.token;
  }

  async function fetchRepoInstallationId(repoFullName: string): Promise<string | null> {
    const safeRepo = assertSafeRepoSlug(repoFullName, "github repoFullName");
    const cacheKey = repoFullName.toLowerCase();
    const appJwt = await signGitHubAppJwt({
      appId: params.appId,
      privateKeyPem: params.privateKeyPem,
    });
    const response = await fetchImpl(`${apiBaseUrl}/repos/${safeRepo}/installation`, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
      headers: {
        authorization: `Bearer ${appJwt}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "unici",
      },
    });
    if (response.status === 404) {
      recordInstallationCache(cacheKey, null, installationMissCacheTtlMs);
      return null;
    }
    if (!response.ok) {
      throw new Error(`GitHub repo installation lookup failed: HTTP ${response.status}`);
    }
    const bytesResult = await readBoundedBytes(
      response,
      maxInstallationResponseBytes,
      "github repo installation",
    );
    if (!bytesResult.ok) {
      throw new Error(`GitHub repo installation response rejected: ${bytesResult.error}`);
    }
    const parsed = v.parse(
      repoInstallationResponseSchema,
      JSON.parse(textDecoder.decode(bytesResult.value)),
    );
    const installationId = String(parsed.id);
    recordInstallationCache(cacheKey, installationId, installationIdCacheTtlMs);
    return installationId;
  }

  return {
    async getInstallationToken(installationId: string): Promise<string> {
      const cached = cache.get(installationId);
      if (cached && cached.expiresAtMs - tokenRefreshSkewMs > Date.now()) {
        return cached.token;
      }
      const existingPromise = inflight.get(installationId);
      if (existingPromise) {
        return existingPromise;
      }
      const promise = mintToken(installationId).finally(() => {
        inflight.delete(installationId);
      });
      inflight.set(installationId, promise);
      return promise;
    },

    async resolveRepoInstallationId(repoFullName: string): Promise<string | null> {
      const cacheKey = repoFullName.toLowerCase();
      const cached = installationCache.get(cacheKey);
      if (cached && cached.expiresAtMs > Date.now()) {
        return cached.installationId;
      }
      const existingPromise = installationInflight.get(cacheKey);
      if (existingPromise) {
        return existingPromise;
      }
      const promise = fetchRepoInstallationId(repoFullName).finally(() => {
        installationInflight.delete(cacheKey);
      });
      installationInflight.set(cacheKey, promise);
      return promise;
    },

    clearCache(): void {
      cache.clear();
      installationCache.clear();
    },
  };
}

export async function fetchCheckRunAnnotations(params: {
  repoFullName: string;
  checkRunId: number | string;
  token: string;
  apiBaseUrl?: string;
  allowInsecureLocalhost?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<CheckRunAnnotation[]> {
  const apiBaseUrl = normalizeExternalApiBaseUrl(
    params.apiBaseUrl ?? defaultGitHubApiBaseUrl,
    "github apiBaseUrl",
    { allowInsecureLocalhost: params.allowInsecureLocalhost },
  );
  const safeRepo = assertSafeRepoSlug(params.repoFullName, "github repoFullName");
  const safeCheckRunId = assertSafePathSegment(String(params.checkRunId), "github checkRunId");
  const fetchImpl = params.fetchImpl ?? fetch;
  const response = await fetchImpl(
    `${apiBaseUrl}/repos/${safeRepo}/check-runs/${safeCheckRunId}/annotations`,
    {
      method: "GET",
      headers: {
        authorization: `Bearer ${params.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "unici",
      },
    },
  );
  if (!response.ok) {
    throw new Error(`GitHub check-run annotations request failed: HTTP ${response.status}`);
  }
  return v.parse(v.array(checkRunAnnotationSchema), await response.json());
}

const workflowRunResponseSchema = v.object({
  event: v.optional(v.nullable(v.string())),
  head_repository: v.optional(v.nullable(v.object({ full_name: v.string() }))),
  pull_requests: v.optional(v.array(v.object({ number: v.number() })), []),
});

export async function fetchGitHubRepoFileText(params: {
  repoFullName: string;
  filePath: string;
  ref: string;
  token: string;
  apiBaseUrl?: string;
  allowInsecureLocalhost?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<string | null> {
  const apiBaseUrl = normalizeExternalApiBaseUrl(
    params.apiBaseUrl ?? defaultGitHubApiBaseUrl,
    "github apiBaseUrl",
    { allowInsecureLocalhost: params.allowInsecureLocalhost },
  );
  const safeRepo = assertSafeRepoSlug(params.repoFullName, "github repoFullName");
  const safePath = params.filePath
    .split("/")
    .map((segment) => assertSafePathSegment(segment, "github filePath"))
    .join("/");
  const url = new URL(`${apiBaseUrl}/repos/${safeRepo}/contents/${safePath}`);
  url.searchParams.set("ref", params.ref);
  const fetchImpl = params.fetchImpl ?? fetch;
  const response = await fetchImpl(url.toString(), {
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(5_000),
    headers: {
      authorization: `Bearer ${params.token}`,
      accept: "application/vnd.github.raw+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "unici",
    },
  });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`GitHub contents request failed (${params.filePath}): HTTP ${response.status}`);
  }
  const bytesResult = await readBoundedBytes(response, maxGitHubContentBytes, params.filePath);
  if (!bytesResult.ok) {
    throw new Error(`GitHub contents response rejected (${params.filePath}): ${bytesResult.error}`);
  }
  return textDecoder.decode(bytesResult.value);
}

export async function fetchWorkflowRunTriggerContext(params: {
  repoFullName: string;
  workflowRunId: number;
  token: string;
  apiBaseUrl?: string;
  allowInsecureLocalhost?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<{ trigger: string | null; prNumber: number | null; isForkPr: boolean }> {
  const apiBaseUrl = normalizeExternalApiBaseUrl(
    params.apiBaseUrl ?? defaultGitHubApiBaseUrl,
    "github apiBaseUrl",
    { allowInsecureLocalhost: params.allowInsecureLocalhost },
  );
  const safeRepo = assertSafeRepoSlug(params.repoFullName, "github repoFullName");
  const safeRunId = assertSafePathSegment(String(params.workflowRunId), "github workflowRunId");
  const fetchImpl = params.fetchImpl ?? fetch;
  const response = await fetchImpl(`${apiBaseUrl}/repos/${safeRepo}/actions/runs/${safeRunId}`, {
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(5_000),
    headers: {
      authorization: `Bearer ${params.token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "unici",
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub workflow run request failed: HTTP ${response.status}`);
  }
  const parsed = v.parse(workflowRunResponseSchema, await response.json());
  const prNumber = parsed.pull_requests[0]?.number ?? null;
  const headRepo = parsed.head_repository?.full_name;
  const isForkPr =
    prNumber !== null &&
    (headRepo === undefined || headRepo.toLowerCase() !== params.repoFullName.toLowerCase());
  return {
    trigger: parsed.event ?? null,
    prNumber,
    isForkPr,
  };
}

export interface CheckRunPayload {
  name: string;
  head_sha: string;
  details_url: string;
  external_id: string;
  status: "queued" | "in_progress" | "completed";
  conclusion?: "success" | "failure" | "cancelled" | "skipped";
  output: {
    title: string;
    summary: string;
    text?: string;
  };
}

function mapBuildStatusToCheckState(status: BuildStatus): {
  status: CheckRunPayload["status"];
  conclusion?: CheckRunPayload["conclusion"];
} {
  switch (status) {
    case "cached":
    case "succeeded":
      return { status: "completed", conclusion: "success" };
    case "failed_build":
    case "dependency_failed":
    case "aborted_infra":
      return { status: "completed", conclusion: "failure" };
    case "cancelled":
      return { status: "completed", conclusion: "cancelled" };
    case "running":
      return { status: "in_progress" };
    case "blocked":
    case "queued":
      return { status: "queued" };
  }
}

function summarizeSystemStatus(builds: readonly Build[]): {
  status: CheckRunPayload["status"];
  conclusion?: CheckRunPayload["conclusion"];
} {
  if (builds.some((build) => build.status === "running")) {
    return { status: "in_progress" };
  }
  if (builds.some((build) => build.status === "queued" || build.status === "blocked")) {
    return { status: "queued" };
  }
  if (
    builds.some(
      (build) =>
        build.status === "failed_build" ||
        build.status === "dependency_failed" ||
        build.status === "aborted_infra",
    )
  ) {
    return { status: "completed", conclusion: "failure" };
  }
  if (builds.some((build) => build.status === "cancelled")) {
    return { status: "completed", conclusion: "cancelled" };
  }
  return { status: "completed", conclusion: "success" };
}

function escapeMarkdownCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ").replaceAll("\r", " ");
}

export function buildCheckRunPayloads(params: {
  evaluationId: string;
  headSha: string;
  builds: readonly Build[];
  publicBaseUrl: string;
  changedBuildIds?: readonly string[];
}): CheckRunPayload[] {
  const detailsUrl = `${stripTrailingSlashes(params.publicBaseUrl)}/eval/${encodeURIComponent(params.evaluationId)}`;
  const changedSet =
    params.changedBuildIds && params.changedBuildIds.length > 0
      ? new Set(params.changedBuildIds)
      : null;
  if (params.builds.length <= individualCheckRunThreshold) {
    const selectedBuilds = changedSet
      ? params.builds.filter((build) => changedSet.has(build.id))
      : params.builds;
    return selectedBuilds.map((build) => {
      const state = mapBuildStatusToCheckState(build.status);
      return {
        name: `${build.attrPath} (${build.system})`,
        head_sha: params.headSha,
        details_url: detailsUrl,
        external_id: build.id,
        status: state.status,
        ...(state.conclusion !== undefined ? { conclusion: state.conclusion } : {}),
        output: {
          title: `${build.attrPath}: ${build.status}`,
          summary: `Derivation \`${build.drvPath}\` on \`${build.system}\` (${build.isCached ? "cached" : build.status}).`,
        },
      };
    });
  }

  const bySystem = new Map<string, Build[]>();
  for (const build of params.builds) {
    const group = bySystem.get(build.system) ?? [];
    group.push(build);
    bySystem.set(build.system, group);
  }

  const affectedSystems = changedSet
    ? new Set(
        params.builds.filter((build) => changedSet.has(build.id)).map((build) => build.system),
      )
    : null;
  const payloads: CheckRunPayload[] = [];
  for (const [system, group] of [...bySystem.entries()].toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (affectedSystems && !affectedSystems.has(system)) {
      continue;
    }
    const state = summarizeSystemStatus(group);
    const counts = {
      succeeded: group.filter((b) => b.status === "succeeded" || b.status === "cached").length,
      failed: group.filter(
        (b) =>
          b.status === "failed_build" ||
          b.status === "dependency_failed" ||
          b.status === "aborted_infra",
      ).length,
      active: group.filter(
        (b) => b.status === "running" || b.status === "queued" || b.status === "blocked",
      ).length,
      cancelled: group.filter((b) => b.status === "cancelled").length,
    };
    const header = ["| Attribute | Status | Derivation |", "| --- | --- | --- |"];
    const rows = group.map(
      (build) =>
        `| \`${escapeMarkdownCell(build.attrPath)}\` | ${escapeMarkdownCell(build.status)} | \`${escapeMarkdownCell(build.drvPath)}\` |`,
    );
    const lines = [...header];
    let textLength = lines.join("\n").length;
    let omittedCount = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (textLength + 1 + row.length > maxCheckOutputTextChars) {
        omittedCount = rows.length - i;
        break;
      }
      lines.push(row);
      textLength += 1 + row.length;
    }
    if (omittedCount > 0) {
      lines.push("");
      lines.push(
        `Truncated ${omittedCount} additional build(s). [View full evaluation](${detailsUrl}).`,
      );
    }
    payloads.push({
      name: `unici (${system})`,
      head_sha: params.headSha,
      details_url: detailsUrl,
      external_id: `${params.evaluationId}:${system}`,
      status: state.status,
      ...(state.conclusion !== undefined ? { conclusion: state.conclusion } : {}),
      output: {
        title: `${system}: ${counts.succeeded} ok, ${counts.failed} failed, ${counts.active} pending`,
        summary: `Aggregated ${group.length} builds for \`${system}\` (${counts.succeeded} succeeded/cached, ${counts.failed} failed, ${counts.active} active, ${counts.cancelled} cancelled). [View evaluation](${detailsUrl}).`,
        text: lines.join("\n"),
      },
    });
  }
  return payloads;
}

export async function projectEvaluationChecks(params: {
  repoFullName: string;
  headSha: string;
  evaluationId: string;
  builds: readonly Build[];
  publicBaseUrl: string;
  token: string;
  apiBaseUrl?: string;
  allowInsecureLocalhost?: boolean;
  existingCheckRunIds?: ReadonlyMap<string, number>;
  changedBuildIds?: readonly string[];
  onCheckRunUpserted?: (externalId: string, checkRunId: number) => Promise<void>;
  fetchImpl?: typeof fetch;
}): Promise<Array<{ id: number; name: string; htmlUrl: string | null }>> {
  const apiBaseUrl = normalizeExternalApiBaseUrl(
    params.apiBaseUrl ?? defaultGitHubApiBaseUrl,
    "github apiBaseUrl",
    { allowInsecureLocalhost: params.allowInsecureLocalhost },
  );
  const safeRepo = assertSafeRepoSlug(params.repoFullName, "github repoFullName");
  const fetchImpl = params.fetchImpl ?? fetch;
  const payloads = buildCheckRunPayloads({
    evaluationId: params.evaluationId,
    headSha: params.headSha,
    builds: params.builds,
    publicBaseUrl: params.publicBaseUrl,
    changedBuildIds: params.changedBuildIds,
  });

  const upserted: Array<{ id: number; name: string; htmlUrl: string | null }> = [];
  for (const payload of payloads) {
    const existingId = params.existingCheckRunIds?.get(payload.external_id);
    const isUpdate = existingId !== undefined;
    const url = isUpdate
      ? `${apiBaseUrl}/repos/${safeRepo}/check-runs/${assertSafePathSegment(String(existingId), "github checkRunId")}`
      : `${apiBaseUrl}/repos/${safeRepo}/check-runs`;
    const body = isUpdate
      ? {
          name: payload.name,
          details_url: payload.details_url,
          external_id: payload.external_id,
          status: payload.status,
          ...(payload.conclusion !== undefined ? { conclusion: payload.conclusion } : {}),
          output: payload.output,
        }
      : payload;
    const response = await fetchImpl(url, {
      method: isUpdate ? "PATCH" : "POST",
      headers: {
        authorization: `Bearer ${params.token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "unici",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw new Error(
        `GitHub check-run ${isUpdate ? "update" : "creation"} failed (${payload.name}): HTTP ${response.status}`,
      );
    }
    const parsed = v.parse(checkRunResponseSchema, await response.json());
    if (params.onCheckRunUpserted) {
      await params.onCheckRunUpserted(payload.external_id, parsed.id);
    }
    upserted.push({
      id: parsed.id,
      name: parsed.name,
      htmlUrl: parsed.html_url ?? null,
    });
  }
  return upserted;
}
