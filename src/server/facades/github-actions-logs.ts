import * as v from "valibot";
import { readBoundedBytes } from "../http/body.ts";
import {
  assertSafePathSegment,
  assertSafeRepoSlug,
  normalizeExternalApiBaseUrl,
} from "../http/url.ts";

const defaultGitHubApiBaseUrl = "https://api.github.com";
const jobsApiTimeoutMs = 8_000;
const logBlobTimeoutMs = 10_000;
const maxJobsResponseBytes = 1024 * 1024;
const maxRawLogBytes = 4 * 1024 * 1024;
const maxLinesPerStep = 500;
const stepHeadLines = 120;
const stepTailLines = 380;
const maxTotalJobLines = 2_500;
const completedCacheTtlMs = 5 * 60_000;
const activeCacheTtlMs = 5_000;
const maxHydratedCacheEntries = 24;
const textDecoder = new TextDecoder();

const gitHubWorkflowStepSchema = v.looseObject({
  name: v.string(),
  status: v.string(),
  conclusion: v.optional(v.nullable(v.string())),
  number: v.number(),
  started_at: v.optional(v.nullable(v.string())),
  completed_at: v.optional(v.nullable(v.string())),
});

const gitHubWorkflowJobSchema = v.looseObject({
  id: v.pipe(v.number(), v.integer(), v.minValue(1)),
  name: v.string(),
  html_url: v.optional(v.nullable(v.string())),
  runner_name: v.optional(v.nullable(v.string())),
  status: v.string(),
  conclusion: v.optional(v.nullable(v.string())),
  started_at: v.optional(v.nullable(v.string())),
  completed_at: v.optional(v.nullable(v.string())),
  steps: v.optional(v.array(gitHubWorkflowStepSchema), []),
});

const gitHubWorkflowJobsResponseSchema = v.looseObject({
  jobs: v.optional(v.array(gitHubWorkflowJobSchema), []),
});

type GitHubWorkflowJob = v.InferOutput<typeof gitHubWorkflowJobSchema>;
type GitHubWorkflowStep = v.InferOutput<typeof gitHubWorkflowStepSchema>;

export interface ParsedGitHubActionsJobDrvPath {
  runId: string;
  runAttempt: number;
  jobKey: string;
}

export interface HydratedPipelineStepLine {
  content: string;
  stream: "stdout" | "stderr";
  timeIso: string;
}

export interface HydratedPipelineStep {
  name: string;
  kind: "user" | "system";
  command?: string;
  status: "in_progress" | "completed";
  outcome?: "success" | "failed";
  startedAtIso: string;
  finishedAtIso?: string;
  lines: HydratedPipelineStepLine[];
}

export interface HydratedGitHubActionsJob {
  jobId: number;
  jobName: string;
  htmlUrl: string | null;
  runnerName: string | null;
  status: "queued" | "in_progress" | "completed";
  conclusion: string | null;
  steps: HydratedPipelineStep[];
}

function isAllAsciiDigits(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) {
      return false;
    }
  }
  return true;
}

export function parseGitHubActionsJobDrvPath(
  drvPath: string,
): ParsedGitHubActionsJobDrvPath | null {
  const prefix = "job:gha:";
  if (!drvPath.startsWith(prefix)) {
    return null;
  }
  const remainder = drvPath.slice(prefix.length);
  const firstColon = remainder.indexOf(":");
  if (firstColon <= 0) {
    return null;
  }
  const runId = remainder.slice(0, firstColon);
  if (!isAllAsciiDigits(runId)) {
    return null;
  }
  const afterRunId = remainder.slice(firstColon + 1);
  const secondColon = afterRunId.indexOf(":");
  if (secondColon <= 0) {
    return null;
  }
  const attemptRaw = afterRunId.slice(0, secondColon);
  if (!isAllAsciiDigits(attemptRaw)) {
    return null;
  }
  const runAttempt = Number(attemptRaw);
  if (!Number.isSafeInteger(runAttempt) || runAttempt < 1) {
    return null;
  }
  // Keep everything after the fourth colon intact because job names may contain colons
  const jobKey = afterRunId.slice(secondColon + 1);
  if (jobKey.length === 0) {
    return null;
  }
  return { runId, runAttempt, jobKey };
}

function normalizeJobTokenSet(raw: string): Set<string> {
  const tokens = new Set<string>();
  let current = "";
  const lower = raw.toLowerCase();
  for (let i = 0; i < lower.length; i += 1) {
    const code = lower.charCodeAt(i);
    const isAlphaNum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (isAlphaNum) {
      current += lower[i]!;
    } else if (current.length > 0) {
      tokens.add(current);
      current = "";
    }
  }
  if (current.length > 0) {
    tokens.add(current);
  }
  return tokens;
}

function countTokenOverlap(left: Set<string>, right: Set<string>): number {
  let overlap = 0;
  for (const token of left) {
    if (right.has(token)) {
      overlap += 1;
    } else if (token.length >= 4) {
      for (const candidate of right) {
        if (candidate.length >= 4 && (token.startsWith(candidate) || candidate.startsWith(token))) {
          overlap += 1;
          break;
        }
      }
    }
  }
  return overlap;
}

export function matchGitHubWorkflowJob(
  jobs: readonly GitHubWorkflowJob[],
  jobKey: string,
  buildCreatedAtMs: number,
): GitHubWorkflowJob | null {
  if (jobs.length === 0) {
    return null;
  }
  const exact = jobs.find((job) => job.name === jobKey);
  if (exact) {
    return exact;
  }
  const lowerKey = jobKey.toLowerCase();
  const caseInsensitive = jobs.find((job) => job.name.toLowerCase() === lowerKey);
  if (caseInsensitive) {
    return caseInsensitive;
  }
  const matrixMatch = jobs.find((job) => {
    const lowerName = job.name.toLowerCase();
    return lowerName.startsWith(`${lowerKey} (`) || lowerName.endsWith(` / ${lowerKey}`);
  });
  if (matrixMatch) {
    return matrixMatch;
  }
  if (jobs.length === 1) {
    return jobs[0]!;
  }
  const keyTokens = normalizeJobTokenSet(jobKey);
  let bestTokenJob: GitHubWorkflowJob | null = null;
  let bestOverlap = 0;
  for (const job of jobs) {
    const overlap = countTokenOverlap(keyTokens, normalizeJobTokenSet(job.name));
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestTokenJob = job;
    }
  }
  if (bestTokenJob && bestOverlap > 0) {
    return bestTokenJob;
  }
  let closestJob: GitHubWorkflowJob | null = null;
  let closestDeltaMs = Number.POSITIVE_INFINITY;
  for (const job of jobs) {
    if (!job.started_at) {
      continue;
    }
    const startedMs = Date.parse(job.started_at);
    if (!Number.isFinite(startedMs) || startedMs > buildCreatedAtMs + 30_000) {
      continue;
    }
    const delta = Math.abs(buildCreatedAtMs - startedMs);
    if (delta < closestDeltaMs) {
      closestDeltaMs = delta;
      closestJob = job;
    }
  }
  return closestJob;
}

interface ParsedTimestampedLine {
  timeIso: string;
  timeMs: number;
  text: string;
}

function isIsoTimestampPrefix(value: string): boolean {
  // Check YYYY-MM-DDTHH:MM:SS...Z prefix without regex
  if (value.length < 20 || value[4] !== "-" || value[7] !== "-" || value[10] !== "T") {
    return false;
  }
  if (value[13] !== ":" || value[16] !== ":" || !value.endsWith("Z")) {
    return false;
  }
  const digitPositions = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18];
  for (const pos of digitPositions) {
    const code = value.charCodeAt(pos);
    if (code < 48 || code > 57) {
      return false;
    }
  }
  return true;
}

function parseTimestampedLogLines(
  rawText: string,
  fallbackTimeIso: string,
): ParsedTimestampedLine[] {
  const stripped = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  const rawLines = stripped.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const fallbackMs = Date.parse(fallbackTimeIso);
  let lastTimeIso = fallbackTimeIso;
  let lastTimeMs = Number.isFinite(fallbackMs) ? fallbackMs : 0;
  const parsed: ParsedTimestampedLine[] = [];
  for (const line of rawLines) {
    const spaceIndex = line.indexOf(" ");
    if (spaceIndex >= 20 && spaceIndex <= 35) {
      const candidate = line.slice(0, spaceIndex);
      if (isIsoTimestampPrefix(candidate)) {
        const candidateMs = Date.parse(candidate);
        if (Number.isFinite(candidateMs)) {
          lastTimeIso = candidate;
          lastTimeMs = candidateMs;
          parsed.push({
            timeIso: candidate,
            timeMs: candidateMs,
            text: line.slice(spaceIndex + 1),
          });
          continue;
        }
      }
    }
    parsed.push({ timeIso: lastTimeIso, timeMs: lastTimeMs, text: line });
  }
  return parsed;
}

function isTopLevelRunGroup(text: string): boolean {
  if (!text.startsWith("##[group]Run ")) {
    return false;
  }
  const command = text.slice("##[group]Run ".length).trim();
  if (
    command.startsWith("/") ||
    command.startsWith("./") ||
    command.startsWith("${") ||
    command.includes("/_actions/")
  ) {
    return false;
  }
  return true;
}

function isSystemStepName(name: string): boolean {
  return name === "Set up job" || name === "Complete job" || name.startsWith("Post ");
}

function formatLogLine(text: string, timeIso: string): HydratedPipelineStepLine | null {
  if (text.startsWith("##[endgroup]")) {
    return null;
  }
  if (text.startsWith("##[group]")) {
    return {
      content: `\x1b[2m▸ ${text.slice("##[group]".length)}\x1b[0m`,
      stream: "stdout",
      timeIso,
    };
  }
  if (text.startsWith("[command]")) {
    return {
      content: `\x1b[36m$ ${text.slice("[command]".length)}\x1b[0m`,
      stream: "stdout",
      timeIso,
    };
  }
  if (text.startsWith("##[error]")) {
    return {
      content: `\x1b[31m✖ ${text.slice("##[error]".length)}\x1b[0m`,
      stream: "stderr",
      timeIso,
    };
  }
  if (text.startsWith("##[warning]")) {
    return {
      content: `\x1b[33m⚠ ${text.slice("##[warning]".length)}\x1b[0m`,
      stream: "stdout",
      timeIso,
    };
  }
  if (text.startsWith("##[notice]")) {
    return {
      content: `\x1b[36mℹ ${text.slice("##[notice]".length)}\x1b[0m`,
      stream: "stdout",
      timeIso,
    };
  }
  if (text.startsWith("##[debug]")) {
    return {
      content: `\x1b[2m${text.slice("##[debug]".length)}\x1b[0m`,
      stream: "stdout",
      timeIso,
    };
  }
  return { content: text, stream: "stdout", timeIso };
}

function truncateStepLines(
  lines: readonly HydratedPipelineStepLine[],
  maxLines: number,
  headLines: number,
  tailLines: number,
): HydratedPipelineStepLine[] {
  if (lines.length <= maxLines) {
    return [...lines];
  }
  const safeHead = Math.min(headLines, Math.max(0, maxLines - 1));
  const safeTail = Math.min(tailLines, Math.max(0, maxLines - 1 - safeHead));
  const omitted = lines.length - safeHead - safeTail;
  const noticeTime = lines[safeHead]?.timeIso ?? lines[0]?.timeIso ?? new Date(0).toISOString();
  return [
    ...lines.slice(0, safeHead),
    {
      content: `\x1b[2m… (${omitted} lines omitted — full log on GitHub Actions)\x1b[0m`,
      stream: "stdout",
      timeIso: noticeTime,
    },
    ...(safeTail > 0 ? lines.slice(lines.length - safeTail) : []),
  ];
}

function mapStepOutcome(step: GitHubWorkflowStep): "success" | "failed" | undefined {
  if (step.status !== "completed") {
    return undefined;
  }
  if (step.conclusion === "success" || step.conclusion === "neutral") {
    return "success";
  }
  return "failed";
}

function findStepStartIndex(params: {
  lines: readonly ParsedTimestampedLine[];
  step: GitHubWorkflowStep;
  stepIndex: number;
  searchFrom: number;
}): number {
  const { lines, step, stepIndex, searchFrom } = params;
  if (lines.length === 0 || searchFrom >= lines.length) {
    return lines.length;
  }
  if (stepIndex === 0 && step.name === "Set up job") {
    return 0;
  }
  const stepStartMs = step.started_at ? Date.parse(step.started_at) : Number.NaN;
  const stepEndMs = step.completed_at ? Date.parse(step.completed_at) : stepStartMs;

  if (step.name === "Complete job") {
    for (let i = searchFrom; i < lines.length; i += 1) {
      if (lines[i]!.text.includes("Cleaning up orphan processes")) {
        return i;
      }
    }
    if (Number.isFinite(stepStartMs)) {
      for (let i = searchFrom; i < lines.length; i += 1) {
        if (lines[i]!.timeMs >= stepStartMs) {
          return i;
        }
      }
    }
    return lines.length;
  }

  if (!Number.isFinite(stepStartMs)) {
    return searchFrom;
  }

  const windowStartMs = stepStartMs - 2_000;
  const windowEndMs = Math.max(
    stepStartMs + 5_000,
    Number.isFinite(stepEndMs) ? stepEndMs + 1_000 : stepStartMs + 5_000,
  );
  const isPostStep = step.name.startsWith("Post ");

  let bestGroupIndex = -1;
  let bestGroupDelta = Number.POSITIVE_INFINITY;
  let firstTimeIndex = -1;

  for (let i = searchFrom; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (firstTimeIndex === -1 && line.timeMs >= stepStartMs) {
      firstTimeIndex = i;
    }
    if (line.timeMs > windowEndMs) {
      if (firstTimeIndex !== -1) {
        break;
      }
      continue;
    }
    if (line.timeMs < windowStartMs) {
      continue;
    }
    const matchesPostMarker = isPostStep && line.text.includes("Post job cleanup.");
    const matchesGroup = isPostStep
      ? line.text.startsWith("##[group]Run ")
      : isTopLevelRunGroup(line.text);
    if (matchesPostMarker || matchesGroup) {
      const delta = Math.abs(line.timeMs - stepStartMs);
      if (delta < bestGroupDelta) {
        bestGroupDelta = delta;
        bestGroupIndex = i;
      }
    }
  }

  if (bestGroupIndex !== -1) {
    return bestGroupIndex;
  }
  if (firstTimeIndex !== -1) {
    return firstTimeIndex;
  }
  // Truncated logs ending before stepStartMs must return EOF so later steps exit in O(1)
  return lines.length;
}

export function partitionGitHubJobLogs(params: {
  job: GitHubWorkflowJob;
  rawLogText: string | null;
  logTruncated?: boolean;
}): HydratedPipelineStep[] {
  const executedSteps = [...params.job.steps]
    .filter((step) => step.conclusion !== "skipped" && step.started_at != null)
    .toSorted((left, right) => left.number - right.number);

  if (executedSteps.length === 0) {
    return [];
  }

  const fallbackTimeIso =
    params.job.started_at ?? executedSteps[0]!.started_at ?? new Date(0).toISOString();
  const parsedLines =
    params.rawLogText !== null ? parseTimestampedLogLines(params.rawLogText, fallbackTimeIso) : [];

  const startIndices: number[] = [];
  let searchFrom = 0;
  for (let index = 0; index < executedSteps.length; index += 1) {
    const step = executedSteps[index]!;
    const startIdx = findStepStartIndex({
      lines: parsedLines,
      step,
      stepIndex: index,
      searchFrom,
    });
    startIndices.push(startIdx);
    if (index === 0 && step.name === "Set up job") {
      const stepEndMs = step.completed_at ? Date.parse(step.completed_at) : Number.NaN;
      let completeLineIdx = -1;
      for (let i = startIdx; i < parsedLines.length; i += 1) {
        const line = parsedLines[i]!;
        if (Number.isFinite(stepEndMs) && line.timeMs > stepEndMs + 5_000) {
          break;
        }
        if (line.text.includes("Complete job name:")) {
          completeLineIdx = i;
          break;
        }
      }
      searchFrom =
        completeLineIdx !== -1 ? completeLineIdx + 1 : Math.min(parsedLines.length, startIdx + 1);
    } else {
      searchFrom = Math.min(parsedLines.length, startIdx + 1);
    }
  }

  const keptSteps: HydratedPipelineStep[] = [];
  for (let index = 0; index < executedSteps.length; index += 1) {
    const step = executedSteps[index]!;
    const startIdx = startIndices[index]!;
    const endIdx = index + 1 < startIndices.length ? startIndices[index + 1]! : parsedLines.length;

    // Drop passing boilerplate cleanup steps after slicing so trailing cleanup lines stay out of the last user step
    if (
      (step.name === "Complete job" || step.name.startsWith("Post ")) &&
      step.status === "completed" &&
      step.conclusion === "success"
    ) {
      continue;
    }

    const slice = parsedLines.slice(startIdx, Math.max(startIdx, endIdx));
    let command: string | undefined;
    let bodyStartOffset = 0;
    if (slice.length > 0 && slice[0]!.text.startsWith("##[group]Run ")) {
      const extracted = slice[0]!.text.slice("##[group]Run ".length).trim();
      if (extracted.length > 0) {
        command = extracted;
      }
      if (slice.length > 1 && slice[1]!.text.startsWith("##[endgroup]")) {
        bodyStartOffset = 2;
      }
    }

    const formattedLines: HydratedPipelineStepLine[] = [];
    for (let i = bodyStartOffset; i < slice.length; i += 1) {
      const formatted = formatLogLine(slice[i]!.text, slice[i]!.timeIso);
      if (formatted !== null) {
        formattedLines.push(formatted);
      }
    }

    const boundedLines = truncateStepLines(
      formattedLines,
      maxLinesPerStep,
      stepHeadLines,
      stepTailLines,
    );
    const outcome = mapStepOutcome(step);
    keptSteps.push({
      name: step.name,
      kind: isSystemStepName(step.name) ? "system" : "user",
      ...(command !== undefined ? { command } : {}),
      status: step.status === "completed" ? "completed" : "in_progress",
      ...(outcome !== undefined ? { outcome } : {}),
      startedAtIso: step.started_at!,
      ...(step.status === "completed" && step.completed_at
        ? { finishedAtIso: step.completed_at }
        : {}),
      lines: boundedLines,
    });
  }

  // Enforce a global line ceiling across the whole hydrated job
  let totalLines = keptSteps.reduce((sum, step) => sum + step.lines.length, 0);
  if (totalLines > maxTotalJobLines) {
    const perStepLimit = Math.max(40, Math.floor(maxTotalJobLines / Math.max(1, keptSteps.length)));
    for (const step of keptSteps) {
      if (step.lines.length > perStepLimit) {
        const before = step.lines.length;
        step.lines = truncateStepLines(
          step.lines,
          perStepLimit,
          Math.floor(perStepLimit * 0.25),
          Math.floor(perStepLimit * 0.7),
        );
        totalLines -= before - step.lines.length;
      }
    }
    if (totalLines > maxTotalJobLines) {
      let remaining = maxTotalJobLines;
      for (const step of keptSteps) {
        if (remaining <= 0) {
          step.lines = [];
        } else if (step.lines.length > remaining) {
          step.lines = truncateStepLines(
            step.lines,
            remaining,
            Math.floor(remaining * 0.25),
            Math.floor(remaining * 0.7),
          );
          remaining = 0;
        } else {
          remaining -= step.lines.length;
        }
      }
    }
  }

  if (params.logTruncated && keptSteps.length > 0) {
    const lastStep = keptSteps[keptSteps.length - 1]!;
    const noticeTime = lastStep.finishedAtIso ?? lastStep.startedAtIso;
    lastStep.lines.push({
      content: "\x1b[2m… (raw GitHub Actions log exceeded 4 MiB and was truncated)\x1b[0m",
      stream: "stdout",
      timeIso: noticeTime,
    });
  }

  return keptSteps;
}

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

export interface GitHubActionsJobHydrator {
  hydrate(params: {
    repoFullName: string;
    runId: string;
    runAttempt: number;
    jobKey: string;
    buildCreatedAtMs: number;
    token: string;
  }): Promise<HydratedGitHubActionsJob | null>;
  clearCache(): void;
}

export function createGitHubActionsJobHydrator(options?: {
  apiBaseUrl?: string;
  allowInsecureLocalhost?: boolean;
  fetchImpl?: typeof fetch;
  maxEntries?: number;
  now?: () => number;
}): GitHubActionsJobHydrator {
  const maxEntries = options?.maxEntries ?? maxHydratedCacheEntries;
  const now = options?.now ?? (() => Date.now());
  const cache = new Map<string, { value: HydratedGitHubActionsJob | null; expiresAtMs: number }>();
  const inflight = new Map<string, Promise<HydratedGitHubActionsJob | null>>();

  function store(key: string, value: HydratedGitHubActionsJob | null): void {
    const currentMs = now();
    if (cache.size >= maxEntries) {
      for (const [entryKey, entry] of cache) {
        if (entry.expiresAtMs <= currentMs) {
          cache.delete(entryKey);
        }
      }
      if (cache.size >= maxEntries) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) {
          cache.delete(oldestKey);
        }
      }
    }
    const ttlMs = value?.status === "completed" ? completedCacheTtlMs : activeCacheTtlMs;
    cache.set(key, { value, expiresAtMs: currentMs + ttlMs });
  }

  return {
    async hydrate(params): Promise<HydratedGitHubActionsJob | null> {
      const cacheKey = `${params.repoFullName.toLowerCase()}\0${params.runId}\0${params.runAttempt}\0${params.jobKey}`;
      const cached = cache.get(cacheKey);
      if (cached && cached.expiresAtMs > now()) {
        // Refresh insertion order so active entries stay cached longer
        cache.delete(cacheKey);
        cache.set(cacheKey, cached);
        return cached.value;
      }
      const existing = inflight.get(cacheKey);
      if (existing) {
        return existing;
      }
      const promise = fetchGitHubActionsJobLogView({
        ...params,
        apiBaseUrl: options?.apiBaseUrl,
        allowInsecureLocalhost: options?.allowInsecureLocalhost,
        fetchImpl: options?.fetchImpl,
      })
        .then((result) => {
          store(cacheKey, result);
          return result;
        })
        .finally(() => {
          inflight.delete(cacheKey);
        });
      inflight.set(cacheKey, promise);
      return promise;
    },
    clearCache(): void {
      cache.clear();
      inflight.clear();
    },
  };
}
