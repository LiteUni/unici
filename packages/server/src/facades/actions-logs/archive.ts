import * as v from "valibot";
import { readBoundedBytes } from "@unici/shared";
import {
  assertSafePathSegment,
  assertSafeRepoSlug,
  normalizeExternalApiBaseUrl,
} from "../../http/url.ts";
import {
  gitHubWorkflowJobsResponseSchema,
  matchGitHubWorkflowJob,
  partitionGitHubJobLogs,
  type HydratedGitHubActionsJob,
} from "./parser.ts";

const defaultGitHubApiBaseUrl = "https://api.github.com";
const jobsApiTimeoutMs = 8_000;
const logBlobTimeoutMs = 10_000;
const maxJobsResponseBytes = 1024 * 1024;
const maxRawLogBytes = 4 * 1024 * 1024;
const textDecoder = new TextDecoder();

async function readLogStreamBounded(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) {
    return { text: "", truncated: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      if (totalBytes + value.byteLength > maxBytes) {
        const remaining = maxBytes - totalBytes;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          totalBytes += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const decoder = new TextDecoder();
  let text = "";
  for (const chunk of chunks) {
    text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  if (truncated) {
    const lastNewline = text.lastIndexOf("\n");
    if (lastNewline !== -1) {
      text = text.slice(0, lastNewline);
    }
  }
  return { text, truncated };
}

async function fetchJobLogText(params: {
  apiBaseUrl: string;
  safeRepo: string;
  jobId: number;
  token: string;
  allowInsecureLocalhost?: boolean;
  fetchImpl: typeof fetch;
}): Promise<{ text: string; truncated: boolean } | null> {
  const safeJobId = assertSafePathSegment(String(params.jobId), "github jobId");
  const initialResponse = await params.fetchImpl(
    `${params.apiBaseUrl}/repos/${params.safeRepo}/actions/jobs/${safeJobId}/logs`,
    {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(jobsApiTimeoutMs),
      headers: {
        authorization: `Bearer ${params.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "unici",
      },
    },
  );

  let blobResponse: Response;
  if (
    initialResponse.status === 301 ||
    initialResponse.status === 302 ||
    initialResponse.status === 303 ||
    initialResponse.status === 307 ||
    initialResponse.status === 308
  ) {
    const location = initialResponse.headers.get("location");
    if (!location) {
      return null;
    }
    let resolvedUrl: URL;
    try {
      resolvedUrl = new URL(location, params.apiBaseUrl);
    } catch {
      return null;
    }
    if (resolvedUrl.username !== "" || resolvedUrl.password !== "") {
      return null;
    }
    normalizeExternalApiBaseUrl(resolvedUrl.origin, "github actions log redirect", {
      allowInsecureLocalhost: params.allowInsecureLocalhost,
    });
    // Signed blob storage rejects requests that include GitHub's Authorization header
    blobResponse = await params.fetchImpl(resolvedUrl.toString(), {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(logBlobTimeoutMs),
      headers: {
        "user-agent": "unici",
      },
    });
  } else {
    blobResponse = initialResponse;
  }

  if (!blobResponse.ok) {
    return null;
  }
  return readLogStreamBounded(blobResponse, maxRawLogBytes);
}

export async function fetchGitHubActionsJobLogView(params: {
  repoFullName: string;
  runId: string;
  runAttempt: number;
  jobKey: string;
  buildCreatedAtMs: number;
  token: string;
  apiBaseUrl?: string;
  allowInsecureLocalhost?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<HydratedGitHubActionsJob | null> {
  const apiBaseUrl = normalizeExternalApiBaseUrl(
    params.apiBaseUrl ?? defaultGitHubApiBaseUrl,
    "github apiBaseUrl",
    { allowInsecureLocalhost: params.allowInsecureLocalhost },
  );
  const safeRepo = assertSafeRepoSlug(params.repoFullName, "github repoFullName");
  const safeRunId = assertSafePathSegment(params.runId, "github runId");
  const safeAttempt = assertSafePathSegment(String(params.runAttempt), "github runAttempt");
  const fetchImpl = params.fetchImpl ?? fetch;

  const jobsResponse = await fetchImpl(
    `${apiBaseUrl}/repos/${safeRepo}/actions/runs/${safeRunId}/attempts/${safeAttempt}/jobs?per_page=100`,
    {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(jobsApiTimeoutMs),
      headers: {
        authorization: `Bearer ${params.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "unici",
      },
    },
  );
  if (!jobsResponse.ok) {
    return null;
  }
  const bytesResult = await readBoundedBytes(
    jobsResponse,
    maxJobsResponseBytes,
    "github workflow jobs",
  );
  if (!bytesResult.ok) {
    return null;
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(textDecoder.decode(bytesResult.value));
  } catch {
    return null;
  }
  const parsed = v.safeParse(gitHubWorkflowJobsResponseSchema, rawJson);
  if (!parsed.success) {
    return null;
  }
  const matchedJob = matchGitHubWorkflowJob(
    parsed.output.jobs,
    params.jobKey,
    params.buildCreatedAtMs,
  );
  if (!matchedJob) {
    return null;
  }

  const jobStatus: HydratedGitHubActionsJob["status"] =
    matchedJob.status === "completed"
      ? "completed"
      : matchedJob.status === "in_progress"
        ? "in_progress"
        : "queued";

  let logResult: { text: string; truncated: boolean } | null = null;
  if (jobStatus === "completed") {
    logResult = await fetchJobLogText({
      apiBaseUrl,
      safeRepo,
      jobId: matchedJob.id,
      token: params.token,
      allowInsecureLocalhost: params.allowInsecureLocalhost,
      fetchImpl,
    });
  }

  const steps = partitionGitHubJobLogs({
    job: matchedJob,
    rawLogText: logResult?.text ?? null,
    logTruncated: logResult?.truncated ?? false,
  });

  return {
    jobId: matchedJob.id,
    jobName: matchedJob.name,
    htmlUrl: matchedJob.html_url ?? null,
    runnerName: matchedJob.runner_name ?? null,
    status: jobStatus,
    conclusion: matchedJob.conclusion ?? null,
    steps,
  };
}
