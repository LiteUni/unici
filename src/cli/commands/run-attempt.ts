import { spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import * as v from "valibot";
import { parseUniciToml, type UniciConfig } from "../../shared/config-schema.ts";
import { parseNixEvalJobsOutput, type IngestPlanBuild } from "../../shared/nix-eval.ts";
import { classifyNixFailure, parseNixLogLine, renderNixLogEvent } from "../../shared/nix-log.ts";
import {
  claimAttemptResponseSchema,
  type CacheWriteCredentials,
  type FailureKind,
} from "../../shared/protocol.ts";
import {
  BatchLogReporter,
  maxLogChunkBytes,
  normalizeHttpUrl,
  postJsonWithRetry,
  splitIntoUtf8Chunks,
  utf8ByteLength,
} from "../client/reporter.ts";
import { readCgroupMetrics, type CgroupMetrics } from "../metrics/cgroup.ts";
import { NixActivityTracker, sliceEventBatches } from "./tee-log.ts";

const maxFlakeLockBytes = 524_288;
const maxQueuedEventBytes = 2 * 1024 * 1024;
const textEncoder = new TextEncoder();

export interface ExecCommandInput {
  command: string;
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface ExecCommandResult {
  exitCode: number | null;
  signal: string | null;
}

export type ExecFn = (input: ExecCommandInput) => Promise<ExecCommandResult>;

export type { CacheWriteCredentials };

const extendedClaimResponseSchema = v.looseObject({
  ...claimAttemptResponseSchema.entries,
  flakeRef: v.optional(v.nullable(v.string())),
  preEvaluated: v.optional(v.boolean()),
});

export type ClaimAssignment = v.InferOutput<typeof extendedClaimResponseSchema>;

export interface RunAttemptOptions {
  serverUrl: string;
  attemptId: string;
  claimToken: string;
  flakeRef?: string;
  command?: string;
  attrRoots?: readonly string[];
  targetsFile?: string;
  runnerName?: string;
  providerId?: string;
  externalRunId?: string;
  diskPath?: string;
}

export interface RunAttemptDeps {
  fetchImpl?: typeof fetch;
  exec?: ExecFn;
  readMetrics?: () => Promise<CgroupMetrics | undefined>;
  readFileText?: (path: string) => Promise<string>;
  fileExists?: (path: string) => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  writeStdout?: (text: string) => void;
  writeStderr?: (text: string) => void;
}

export interface RunAttemptResult {
  attemptId: string;
  status: "succeeded" | "build_error" | "infra_error" | "cancelled";
  failureKind: FailureKind | null;
  failureMessage: string | null;
  exitCode: number | null;
  outputs: Array<{ name: string; outPath: string }>;
  metrics: CgroupMetrics | undefined;
  pushed: boolean;
}

const defaultExec: ExecFn = async (input) => {
  return new Promise<ExecCommandResult>((resolve, reject) => {
    const child = spawn(input.command, [...input.args], {
      env: input.env ? { ...process.env, ...input.env } : process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutDecoder = new TextDecoder();
    const stderrDecoder = new TextDecoder();
    child.stdout?.on("data", (chunk: Uint8Array) => {
      input.onStdout?.(stdoutDecoder.decode(chunk, { stream: true }));
    });
    child.stderr?.on("data", (chunk: Uint8Array) => {
      input.onStderr?.(stderrDecoder.decode(chunk, { stream: true }));
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      const stdoutRest = stdoutDecoder.decode();
      if (stdoutRest.length > 0) {
        input.onStdout?.(stdoutRest);
      }
      const stderrRest = stderrDecoder.decode();
      if (stderrRest.length > 0) {
        input.onStderr?.(stderrRest);
      }
      resolve({ exitCode: code, signal });
    });
  });
};

function mapFailureKindToAttemptStatus(
  failureKind: FailureKind | null,
): "build_error" | "infra_error" {
  if (failureKind === null || failureKind === "drv_failed") {
    return "build_error";
  }
  return "infra_error";
}

function buildSubstituterArgs(
  substituters: readonly string[],
  extraTrustedPublicKeys: readonly string[] = [],
): string[] {
  const args: string[] = [];
  if (substituters.length > 0) {
    for (const url of substituters) {
      if (url.length === 0 || url.includes(" ") || url.includes("\t") || url.includes("\n")) {
        throw new Error(`Invalid substituter URL: ${url}`);
      }
    }
    args.push("--option", "extra-substituters", substituters.join(" "));
  }
  if (extraTrustedPublicKeys.length > 0) {
    for (const key of extraTrustedPublicKeys) {
      if (key.length === 0 || key.includes(" ") || key.includes("\t") || key.includes("\n")) {
        throw new Error(`Invalid trusted public key: ${key}`);
      }
    }
    args.push("--option", "extra-trusted-public-keys", extraTrustedPublicKeys.join(" "));
  }
  return args;
}

function extractStorePaths(stdoutText: string): string[] {
  const paths: string[] = [];
  for (const line of stdoutText.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("/nix/store/")) {
      paths.push(trimmed);
    }
  }
  return paths;
}

async function sendAttemptComplete(params: {
  serverUrl: string;
  token: string;
  status: RunAttemptResult["status"];
  failureKind: FailureKind | null;
  failureMessage: string | null;
  exitCode: number | null;
  outputs: Array<{ name: string; outPath: string }>;
  unfinishedDrvPaths?: string[];
  finishedAt: number;
  fetchImpl: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  const response = await postJsonWithRetry({
    url: `${params.serverUrl}/api/v1/attempts/complete`,
    body: {
      token: params.token,
      status: params.status,
      failureKind: params.failureKind,
      failureMessage: params.failureMessage,
      exitCode: params.exitCode,
      outputs: params.outputs,
      ...(params.unfinishedDrvPaths && params.unfinishedDrvPaths.length > 0
        ? { unfinishedDrvPaths: params.unfinishedDrvPaths }
        : {}),
      finishedAt: params.finishedAt,
    },
    fetchImpl: params.fetchImpl,
    sleep: params.sleep,
  });
  if (!response.ok) {
    throw new Error(`Failed to complete attempt: HTTP ${response.status}`);
  }
}

async function pushCacheOutputs(params: {
  credentials: CacheWriteCredentials;
  outPaths: readonly string[];
  exec: ExecFn;
  reporter: BatchLogReporter;
}): Promise<ExecCommandResult> {
  const endpoint = normalizeHttpUrl(params.credentials.endpoint, "cache write endpoint");
  if (params.credentials.kind === "firn") {
    return params.exec({
      command: "firn",
      args: ["push", "--url", endpoint, ...params.outPaths],
      env: { FIRN_TOKEN: params.credentials.token },
      onStdout: (chunk) => params.reporter.pushText(chunk, "stdout"),
      onStderr: (chunk) => params.reporter.pushText(chunk, "stderr"),
    });
  }
  if (!params.credentials.cacheName) {
    throw new Error("Attic write credentials must include cacheName");
  }
  return params.exec({
    command: "attic",
    args: ["push", params.credentials.cacheName, ...params.outPaths],
    env: {
      ATTIC_TOKEN: params.credentials.token,
      ATTIC_SERVER_URL: endpoint,
    },
    onStdout: (chunk) => params.reporter.pushText(chunk, "stdout"),
    onStderr: (chunk) => params.reporter.pushText(chunk, "stderr"),
  });
}

const expandPlanResponseSchema = v.looseObject({
  activeBuildId: v.pipe(v.string(), v.minLength(1)),
  builds: v.optional(
    v.array(
      v.looseObject({
        id: v.pipe(v.string(), v.minLength(1)),
        drvPath: v.string(),
      }),
    ),
  ),
});

async function defaultFileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function postAttemptEventsBatch(params: {
  serverUrl: string;
  token: string;
  events: readonly Record<string, unknown>[];
  fetchImpl: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  for (const slice of sliceEventBatches(params.events)) {
    const response = await postJsonWithRetry({
      url: `${params.serverUrl}/api/v1/attempts/events`,
      body: { token: params.token, events: slice },
      fetchImpl: params.fetchImpl,
      sleep: params.sleep,
    });
    if (!response.ok) {
      throw new Error(`Failed to upload attempt events: HTTP ${response.status}`);
    }
  }
}

function dedupeBuildsByDrvPath(builds: readonly IngestPlanBuild[]): IngestPlanBuild[] {
  const byDrv = new Map<string, IngestPlanBuild>();
  for (const build of builds) {
    if (!byDrv.has(build.drvPath)) {
      byDrv.set(build.drvPath, build);
    }
  }
  return [...byDrv.values()];
}

async function pushEligibleOutputs(params: {
  trustTier: ClaimAssignment["trustTier"];
  writeCredentials: readonly CacheWriteCredentials[] | undefined;
  outPaths: readonly string[];
  exec: ExecFn;
  reporter: BatchLogReporter;
}): Promise<{
  ok: boolean;
  pushed: boolean;
  failureMessage?: string;
  exitCode?: number | null;
}> {
  // Never push outputs for untrusted PR attempts even if credentials appear unexpectedly
  const eligible = (params.writeCredentials ?? []).filter((cred) => cred.scope === "main");
  if (
    params.trustTier !== "trusted_only" ||
    eligible.length === 0 ||
    params.outPaths.length === 0
  ) {
    return { ok: true, pushed: false };
  }
  let pushed = false;
  for (const credentials of eligible) {
    const pushResult = await pushCacheOutputs({
      credentials,
      outPaths: params.outPaths,
      exec: params.exec,
      reporter: params.reporter,
    });
    if (pushResult.exitCode !== 0 || pushResult.signal !== null) {
      return {
        ok: false,
        pushed: false,
        failureMessage: `${credentials.kind} push exited with code ${pushResult.exitCode ?? pushResult.signal ?? "unknown"}`,
        exitCode: pushResult.exitCode,
      };
    }
    pushed = true;
  }
  return { ok: true, pushed };
}

async function runSyntheticFallbackAttempt(params: {
  serverUrl: string;
  options: RunAttemptOptions;
  assignment: ClaimAssignment;
  flakeRef: string;
  substituterArgs: readonly string[];
  exec: ExecFn;
  readMetrics: () => Promise<CgroupMetrics | undefined>;
  readFileText: (path: string) => Promise<string>;
  fileExists: (path: string) => Promise<boolean>;
  reporter: BatchLogReporter;
  fetchImpl: typeof fetch;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  writeStderr: (text: string) => void;
}): Promise<{
  status: RunAttemptResult["status"];
  failureKind: FailureKind | null;
  failureMessage: string | null;
  exitCode: number | null;
  outputs: Array<{ name: string; outPath: string }>;
  unfinishedDrvPaths?: string[];
  metrics: CgroupMetrics | undefined;
  pushed: boolean;
}> {
  const isLocalPath = !params.flakeRef.includes(":");
  let repoConfig: UniciConfig | null = null;
  let hasExplicitAttrRoots = false;
  if (isLocalPath) {
    const configPath = join(params.flakeRef, ".unici.toml");
    if (await params.fileExists(configPath)) {
      const rawToml = await params.readFileText(configPath);
      repoConfig = parseUniciToml(rawToml);
      hasExplicitAttrRoots = rawToml.split("\n").some((line) => {
        const trimmed = line.trim();
        return (
          !trimmed.startsWith("#") && trimmed.startsWith("attr_roots") && trimmed.includes("=")
        );
      });
    }
  }

  const fallbackCommand = params.options.command ?? repoConfig?.fallback.command;
  if (fallbackCommand) {
    const cmdResult = await params.exec({
      command: "sh",
      args: ["-lc", fallbackCommand],
      env: {
        UNICI_SERVER_URL: params.serverUrl,
        UNICI_ATTEMPT_ID: params.assignment.attemptId,
        UNICI_PROJECT_SLUG: params.assignment.projectSlug,
        ...(params.assignment.commitSha ? { UNICI_COMMIT_SHA: params.assignment.commitSha } : {}),
        ...(params.assignment.gitRef ? { UNICI_GIT_REF: params.assignment.gitRef } : {}),
      },
      onStdout: (chunk) => params.reporter.pushText(chunk, "stdout"),
      onStderr: (chunk) => params.reporter.pushText(chunk, "stderr"),
    });
    const metrics = await params.readMetrics();
    if (cmdResult.exitCode !== 0 || cmdResult.signal !== null) {
      const failureKind =
        metrics?.oomKilled === true || cmdResult.signal === "SIGKILL"
          ? "oom"
          : (classifyNixFailure(params.reporter.getTailText(), cmdResult.exitCode) ?? "drv_failed");
      return {
        status: mapFailureKindToAttemptStatus(failureKind),
        failureKind,
        failureMessage: `Fallback command exited with code ${cmdResult.exitCode ?? cmdResult.signal ?? "unknown"}`,
        exitCode: cmdResult.exitCode,
        outputs: [],
        metrics,
        pushed: false,
      };
    }
    return {
      status: "succeeded",
      failureKind: null,
      failureMessage: null,
      exitCode: cmdResult.exitCode,
      outputs: [],
      metrics,
      pushed: false,
    };
  }

  const hasFlakeNix = isLocalPath
    ? await params.fileExists(join(params.flakeRef, "flake.nix"))
    : true;
  if (!hasFlakeNix) {
    return {
      status: "build_error",
      failureKind: "drv_failed",
      failureMessage: `Cannot execute synthetic fallback ${params.assignment.drvPath}: add [fallback] command = "..." in .unici.toml or provide a flake.nix`,
      exitCode: 1,
      outputs: [],
      metrics: undefined,
      pushed: false,
    };
  }

  const system = params.assignment.system;
  const runEvalRoot = async (
    target: string,
  ): Promise<{
    ok: boolean;
    builds: IngestPlanBuild[];
    exitCode: number | null;
    signal: string | null;
    errorMessage?: string;
  }> => {
    let evalStdout = "";
    const evalResult = await params.exec({
      command: "nix-eval-jobs",
      args: [
        "--check-cache-status",
        "--constituents",
        "--option",
        "allow-import-from-derivation",
        "false",
        "--option",
        "system",
        system,
        ...params.substituterArgs,
        "--flake",
        target,
      ],
      onStdout: (chunk) => {
        evalStdout += chunk;
      },
      onStderr: (chunk) => params.reporter.pushText(chunk, "stderr"),
    });
    if (evalResult.exitCode !== 0 || evalResult.signal !== null) {
      return {
        ok: false,
        builds: [],
        exitCode: evalResult.exitCode,
        signal: evalResult.signal,
        errorMessage: `nix-eval-jobs exited with code ${evalResult.exitCode ?? evalResult.signal ?? "unknown"} for ${target}`,
      };
    }
    const parsedEval = parseNixEvalJobsOutput(evalStdout);
    if (parsedEval.errors.length > 0) {
      const firstError = parsedEval.errors[0];
      return {
        ok: false,
        builds: [],
        exitCode: 1,
        signal: null,
        errorMessage: `Evaluation failed for ${firstError?.attrPath}: ${firstError?.error}`,
      };
    }
    return {
      ok: true,
      builds: parsedEval.builds.filter((entry) => entry.system === system),
      exitCode: 0,
      signal: null,
    };
  };

  let collectedBuilds: IngestPlanBuild[] = [];
  if (params.options.attrRoots && params.options.attrRoots.length > 0) {
    for (const root of params.options.attrRoots) {
      const evaluated = await runEvalRoot(`${params.flakeRef}#${root}`);
      if (!evaluated.ok) {
        const metrics = await params.readMetrics();
        const failureKind =
          metrics?.oomKilled === true || evaluated.signal === "SIGKILL"
            ? "oom"
            : (classifyNixFailure(params.reporter.getTailText(), evaluated.exitCode) ??
              "drv_failed");
        return {
          status: mapFailureKindToAttemptStatus(failureKind),
          failureKind,
          failureMessage: evaluated.errorMessage ?? "nix-eval-jobs failed",
          exitCode: evaluated.exitCode,
          outputs: [],
          metrics,
          pushed: false,
        };
      }
      collectedBuilds.push(...evaluated.builds);
    }
  } else {
    const candidateRoots =
      hasExplicitAttrRoots && repoConfig
        ? repoConfig.eval.attr_roots
        : ["hydraJobs", "checks", "packages"];
    for (const root of candidateRoots) {
      const target = root.includes(".")
        ? `${params.flakeRef}#${root}`
        : `${params.flakeRef}#${root}.${system}`;
      const evaluated = await runEvalRoot(target);
      if (!evaluated.ok) {
        if (hasExplicitAttrRoots) {
          const metrics = await params.readMetrics();
          const failureKind =
            metrics?.oomKilled === true || evaluated.signal === "SIGKILL"
              ? "oom"
              : (classifyNixFailure(params.reporter.getTailText(), evaluated.exitCode) ??
                "drv_failed");
          return {
            status: mapFailureKindToAttemptStatus(failureKind),
            failureKind,
            failureMessage: evaluated.errorMessage ?? "nix-eval-jobs failed",
            exitCode: evaluated.exitCode,
            outputs: [],
            metrics,
            pushed: false,
          };
        }
        continue;
      }
      if (evaluated.builds.length > 0) {
        collectedBuilds.push(...evaluated.builds);
        // Stop probing once hydraJobs produces targets; checks and packages are fallback roots
        if (root === "hydraJobs" && !hasExplicitAttrRoots) {
          break;
        }
      }
    }
  }

  const systemBuilds = dedupeBuildsByDrvPath(collectedBuilds);
  if (systemBuilds.length === 0) {
    return {
      status: "build_error",
      failureKind: "drv_failed",
      failureMessage: `No derivations found for ${system} in ${params.flakeRef}`,
      exitCode: 1,
      outputs: [],
      metrics: await params.readMetrics(),
      pushed: false,
    };
  }

  let flakeLock: string | undefined;
  if (isLocalPath) {
    const lockPath = join(params.flakeRef, "flake.lock");
    if (await params.fileExists(lockPath)) {
      const rawLock = await params.readFileText(lockPath);
      if (textEncoder.encode(rawLock).byteLength <= maxFlakeLockBytes) {
        flakeLock = rawLock;
      }
    }
  }

  const expandResp = await postJsonWithRetry({
    url: `${params.serverUrl}/api/v1/attempts/expand-plan`,
    body: {
      token: params.options.claimToken,
      ...(flakeLock !== undefined ? { flakeLock } : {}),
      builds: systemBuilds,
    },
    fetchImpl: params.fetchImpl,
    sleep: params.sleep,
  });
  if (!expandResp.ok) {
    throw new Error(`Failed to expand fallback plan: HTTP ${expandResp.status}`);
  }
  const expanded = v.parse(expandPlanResponseSchema, await expandResp.json());

  const uncachedBuilds = systemBuilds.filter((entry) => !entry.isCached);
  if (uncachedBuilds.length === 0) {
    return {
      status: "succeeded",
      failureKind: null,
      failureMessage: null,
      exitCode: 0,
      outputs: [],
      metrics: await params.readMetrics(),
      pushed: false,
    };
  }

  const installables = uncachedBuilds.map((entry) =>
    entry.drvPath.endsWith(".drv") ? `${entry.drvPath}^*` : `${params.flakeRef}#${entry.attrPath}`,
  );
  const tracker = new NixActivityTracker();
  let stderrRemainder = "";
  let buildTailText = "";
  let activeChunkDrvPath: string | undefined;
  let activeChunkText = "";
  let activeChunkBytes = 0;
  const queuedEvents: Record<string, unknown>[] = [];
  let queuedBytes = 0;
  let droppedLogWarningEmitted = false;
  let drainInFlight: Promise<void> | null = null;

  const enqueueEvent = (event: Record<string, unknown>, isLogChunk = false) => {
    const eventBytes = utf8ByteLength(JSON.stringify(event)) + 1;
    // Keep status transitions even if verbose logs saturate the bounded upload buffer
    if (isLogChunk && queuedBytes + eventBytes > maxQueuedEventBytes) {
      if (!droppedLogWarningEmitted) {
        droppedLogWarningEmitted = true;
        params.writeStderr(
          "unici run-attempt warning: dropping excess log chunks while upload buffer is saturated\n",
        );
      }
      return;
    }
    queuedEvents.push(event);
    queuedBytes += eventBytes;
  };

  const commitChunkBuffer = () => {
    if (activeChunkText.length === 0) {
      return;
    }
    const event: Record<string, unknown> = {
      stream: "stderr",
      chunk: activeChunkText,
      timestamp: params.now(),
    };
    if (activeChunkDrvPath !== undefined) {
      event.drvPath = activeChunkDrvPath;
    }
    enqueueEvent(event, true);
    activeChunkText = "";
    activeChunkBytes = 0;
  };

  const scheduleDrain = () => {
    if (drainInFlight !== null || queuedEvents.length === 0) {
      return;
    }
    drainInFlight = (async () => {
      try {
        while (queuedEvents.length > 0) {
          const batch = queuedEvents.splice(0, queuedEvents.length);
          queuedBytes = 0;
          try {
            await postAttemptEventsBatch({
              serverUrl: params.serverUrl,
              token: params.options.claimToken,
              events: batch,
              fetchImpl: params.fetchImpl,
              sleep: params.sleep,
            });
          } catch (error) {
            params.writeStderr(
              `unici run-attempt events warning: ${error instanceof Error ? error.message : String(error)}\n`,
            );
          }
        }
      } finally {
        drainInFlight = null;
      }
    })();
  };

  const emitChunkPieces = (text: string, drvPath: string | undefined) => {
    for (const piece of splitIntoUtf8Chunks(text, maxLogChunkBytes)) {
      const event: Record<string, unknown> = {
        stream: "stderr",
        chunk: piece,
        timestamp: params.now(),
      };
      if (drvPath !== undefined) {
        event.drvPath = drvPath;
      }
      enqueueEvent(event, true);
    }
  };

  let buildStdout = "";
  const processStderrLines = (lines: readonly string[]) => {
    for (const line of lines) {
      const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
      const parsed = parseNixLogLine(trimmed);
      const rendered =
        parsed.kind === "event"
          ? renderNixLogEvent(parsed.event)
          : parsed.kind === "text"
            ? parsed.text
            : parsed.raw;
      if (rendered.length > 0) {
        const lineOut = `${rendered}\n`;
        params.writeStderr(lineOut);
        buildTailText += lineOut;
        if (buildTailText.length > maxLogChunkBytes) {
          buildTailText = buildTailText.slice(buildTailText.length - maxLogChunkBytes);
        }
      }

      const tracked = tracker.onLine(trimmed, params.now());
      const wireLine = `${trimmed}\n`;
      const wireBytes = utf8ByteLength(wireLine);
      if (
        tracked.drvPath !== activeChunkDrvPath ||
        activeChunkBytes + wireBytes > maxLogChunkBytes
      ) {
        commitChunkBuffer();
        activeChunkDrvPath = tracked.drvPath;
      }
      if (wireBytes > maxLogChunkBytes) {
        emitChunkPieces(wireLine, tracked.drvPath);
      } else {
        activeChunkText += wireLine;
        activeChunkBytes += wireBytes;
      }
      for (const ev of tracked.events) {
        if (ev.status === "running") {
          commitChunkBuffer();
          enqueueEvent({ ...ev });
        }
      }
    }
    scheduleDrain();
  };

  // Flush reporter before streaming nix build directly through /attempts/events so each line uploads once
  await params.reporter.flush();
  const buildResult = await params.exec({
    command: "nix",
    args: [
      "build",
      "--no-link",
      "--print-out-paths",
      "--keep-going",
      "--log-format",
      "internal-json",
      ...params.substituterArgs,
      ...installables,
    ],
    onStdout: (chunk) => {
      buildStdout += chunk;
    },
    onStderr: (chunk) => {
      const combined = stderrRemainder + chunk;
      const lines = combined.split("\n");
      stderrRemainder = lines.pop() ?? "";
      processStderrLines(lines);
      if (utf8ByteLength(stderrRemainder) > maxLogChunkBytes) {
        commitChunkBuffer();
        const pieces = splitIntoUtf8Chunks(stderrRemainder, maxLogChunkBytes);
        const tailPiece = pieces.pop() ?? "";
        for (const piece of pieces) {
          emitChunkPieces(piece, undefined);
        }
        stderrRemainder = tailPiece;
        scheduleDrain();
      }
    },
  });
  if (stderrRemainder.length > 0) {
    processStderrLines([stderrRemainder]);
    stderrRemainder = "";
  }
  commitChunkBuffer();
  scheduleDrain();
  if (drainInFlight !== null) {
    await drainInFlight;
  }
  const metrics = await params.readMetrics();
  const realisedSet = new Set(extractStorePaths(buildStdout));
  const realisedList = [...realisedSet];

  const combinedTailText = `${params.reporter.getTailText()}${buildTailText}`;
  const failureKindFromProcess =
    buildResult.exitCode !== 0 || buildResult.signal !== null
      ? metrics?.oomKilled === true || buildResult.signal === "SIGKILL"
        ? "oom"
        : (classifyNixFailure(combinedTailText, buildResult.exitCode) ?? "drv_failed")
      : null;

  const isInfraFailure = failureKindFromProcess !== null && failureKindFromProcess !== "drv_failed";
  const expandedActiveDrvPath = expanded.builds?.find(
    (entry) => entry.id === expanded.activeBuildId,
  )?.drvPath;
  const activeBuild =
    systemBuilds.find((entry) => entry.drvPath === expandedActiveDrvPath) ??
    systemBuilds.find((entry) => entry.drvPath === params.assignment.drvPath) ??
    uncachedBuilds[0];
  const terminalEvents: Record<string, unknown>[] = [];
  const unfinishedDrvPaths: string[] = [];
  let activeBuildOutputs: Array<{ name: string; outPath: string }> = [];
  let missingAnyOutput = false;
  const nowTs = params.now();
  for (const build of uncachedBuilds) {
    const allRealised =
      build.outputs.length > 0
        ? build.outputs.every((output) => realisedSet.has(output.outPath))
        : buildResult.exitCode === 0 && buildResult.signal === null;
    if (allRealised) {
      terminalEvents.push({
        drvPath: build.drvPath,
        status: "succeeded",
        stream: "system",
        timestamp: nowTs,
        ...(build.outputs.length > 0 ? { outputs: build.outputs } : {}),
      });
      if (activeBuild?.drvPath === build.drvPath) {
        activeBuildOutputs = build.outputs.map((o) => ({ name: o.name, outPath: o.outPath }));
      }
    } else {
      missingAnyOutput = true;
      if (isInfraFailure) {
        // Defer unfinished siblings to attempts/complete so retries or exhaustion handle them cleanly
        if (activeBuild?.drvPath !== build.drvPath) {
          unfinishedDrvPaths.push(build.drvPath);
        }
      } else {
        terminalEvents.push({
          drvPath: build.drvPath,
          status: "failed_build",
          stream: "system",
          timestamp: nowTs,
          failureMessage: `Missing realised output(s) for ${build.attrPath}`,
        });
      }
    }
  }
  await postAttemptEventsBatch({
    serverUrl: params.serverUrl,
    token: params.options.claimToken,
    events: terminalEvents,
    fetchImpl: params.fetchImpl,
    sleep: params.sleep,
  });

  if (buildResult.exitCode !== 0 || buildResult.signal !== null || missingAnyOutput) {
    const failureKind = failureKindFromProcess ?? "drv_failed";
    return {
      status: mapFailureKindToAttemptStatus(failureKind),
      failureKind,
      failureMessage:
        buildResult.exitCode !== 0 || buildResult.signal !== null
          ? `nix build exited with code ${buildResult.exitCode ?? buildResult.signal ?? "unknown"}`
          : `One or more derivations failed to realise expected outputs (activeBuildId=${expanded.activeBuildId})`,
      exitCode: buildResult.exitCode !== 0 ? buildResult.exitCode : 1,
      outputs: activeBuildOutputs,
      ...(unfinishedDrvPaths.length > 0 ? { unfinishedDrvPaths } : {}),
      metrics,
      pushed: false,
    };
  }

  const pushResult = await pushEligibleOutputs({
    trustTier: params.assignment.trustTier,
    writeCredentials: params.assignment.writeCredentials,
    outPaths: realisedList,
    exec: params.exec,
    reporter: params.reporter,
  });
  if (!pushResult.ok) {
    return {
      status: "infra_error",
      failureKind: "substituter_error",
      failureMessage: pushResult.failureMessage ?? "cache push failed",
      exitCode: pushResult.exitCode ?? 1,
      outputs: activeBuildOutputs,
      metrics,
      pushed: false,
    };
  }
  return {
    status: "succeeded",
    failureKind: null,
    failureMessage: null,
    exitCode: 0,
    outputs: activeBuildOutputs,
    metrics,
    pushed: pushResult.pushed,
  };
}

export async function runAttemptCommand(
  options: RunAttemptOptions,
  deps: RunAttemptDeps = {},
): Promise<RunAttemptResult> {
  const serverUrl = normalizeHttpUrl(options.serverUrl);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const exec = deps.exec ?? defaultExec;
  const readMetrics = deps.readMetrics ?? (() => readCgroupMetrics({ diskPath: options.diskPath }));
  const readFileText = deps.readFileText ?? ((path) => readFile(path, "utf8"));
  const fileExists = deps.fileExists ?? defaultFileExists;
  const now = deps.now ?? (() => Date.now());
  const writeStdout = deps.writeStdout ?? ((text) => process.stdout.write(text));
  const writeStderr = deps.writeStderr ?? ((text) => process.stderr.write(text));

  const claimResponse = await postJsonWithRetry({
    url: `${serverUrl}/api/v1/attempts/claim`,
    body: {
      token: options.claimToken,
      runnerName: options.runnerName,
      providerId: options.providerId,
      externalRunId: options.externalRunId,
    },
    fetchImpl,
    sleep: deps.sleep,
  });
  if (!claimResponse.ok) {
    throw new Error(`Failed to claim attempt ${options.attemptId}: HTTP ${claimResponse.status}`);
  }
  const assignment = v.parse(extendedClaimResponseSchema, await claimResponse.json());

  const reporter = new BatchLogReporter({
    target: {
      kind: "attempt",
      serverUrl,
      token: options.claimToken,
    },
    fetchImpl,
    sleep: deps.sleep,
    now,
    onEcho: (text, stream) => {
      if (stream === "stderr") {
        writeStderr(text);
      } else {
        writeStdout(text);
      }
    },
    onError: (error) => {
      writeStderr(
        `unici run-attempt log warning: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    },
  });

  const baselineMetrics = await readMetrics();
  const initialDiskUsedBytes = baselineMetrics?.diskUsedBytes;
  const bytesPerGib = 1024 * 1024 * 1024;
  const computeDiskGrowthGb = (current: CgroupMetrics | undefined): number | undefined => {
    if (initialDiskUsedBytes === undefined || current?.diskUsedBytes === undefined) {
      return undefined;
    }
    const deltaBytes = current.diskUsedBytes - initialDiskUsedBytes;
    return deltaBytes > 0 ? Math.ceil(deltaBytes / bytesPerGib) : undefined;
  };

  const heartbeatIntervalMs =
    assignment.heartbeatIntervalSec > 0 ? assignment.heartbeatIntervalSec * 1000 : 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatInFlight = false;
  if (heartbeatIntervalMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (heartbeatInFlight) {
        return;
      }
      heartbeatInFlight = true;
      void (async () => {
        const currentMetrics = await readMetrics();
        await postJsonWithRetry({
          url: `${serverUrl}/api/v1/attempts/heartbeat`,
          body: {
            token: options.claimToken,
            timestamp: now(),
            memoryMbUsed: currentMetrics?.memoryPeakMb,
            // Report disk growth relative to attempt start instead of total filesystem usage
            diskGbUsed: computeDiskGrowthGb(currentMetrics),
          },
          fetchImpl,
          maxRetries: 1,
          sleep: deps.sleep,
        });
      })()
        .catch((error) => {
          writeStderr(
            `unici heartbeat warning: ${error instanceof Error ? error.message : String(error)}\n`,
          );
        })
        .finally(() => {
          heartbeatInFlight = false;
        });
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  }

  const substituterArgs = buildSubstituterArgs(
    assignment.substituters,
    assignment.extraTrustedPublicKeys,
  );
  const flakeRef = options.flakeRef ?? assignment.flakeRef ?? ".";
  let status: RunAttemptResult["status"] = "succeeded";
  let failureKind: FailureKind | null = null;
  let failureMessage: string | null = null;
  let exitCode: number | null = 0;
  let outputs: Array<{ name: string; outPath: string }> = [];
  let unfinishedDrvPaths: string[] | undefined;
  let metrics: CgroupMetrics | undefined;
  let pushed = false;

  reporter.startTimer();
  try {
    const isSyntheticFallback =
      assignment.drvPath.startsWith("fallback:gha:") || assignment.drvPath.startsWith("job:gha:");
    const needsEval =
      !isSyntheticFallback &&
      !options.targetsFile &&
      (assignment.preEvaluated === false ||
        !assignment.drvPath.endsWith(".drv") ||
        (options.attrRoots !== undefined && options.attrRoots.length > 0));

    if (needsEval) {
      const targets =
        options.attrRoots && options.attrRoots.length > 0
          ? options.attrRoots.map((root) => `${flakeRef}#${root}`)
          : [flakeRef];
      for (const target of targets) {
        let evalStdout = "";
        const evalResult = await exec({
          command: "nix-eval-jobs",
          args: [
            "--check-cache-status",
            "--constituents",
            "--option",
            "allow-import-from-derivation",
            "false",
            ...substituterArgs,
            "--flake",
            target,
          ],
          onStdout: (chunk) => {
            evalStdout += chunk;
          },
          onStderr: (chunk) => reporter.pushText(chunk, "stderr"),
        });
        if (evalResult.exitCode !== 0 || evalResult.signal !== null) {
          metrics = await readMetrics();
          failureKind =
            metrics?.oomKilled === true || evalResult.signal === "SIGKILL"
              ? "oom"
              : (classifyNixFailure(reporter.getTailText(), evalResult.exitCode) ?? "drv_failed");
          status = mapFailureKindToAttemptStatus(failureKind);
          failureMessage = `nix-eval-jobs exited with code ${evalResult.exitCode ?? evalResult.signal ?? "unknown"} for ${target}`;
          exitCode = evalResult.exitCode;
          break;
        }
        const parsedEval = parseNixEvalJobsOutput(evalStdout);
        if (parsedEval.errors.length > 0) {
          const firstError = parsedEval.errors[0];
          failureKind = classifyNixFailure(firstError?.error ?? "") ?? "drv_failed";
          status = mapFailureKindToAttemptStatus(failureKind);
          failureMessage = `Evaluation failed for ${firstError?.attrPath}: ${firstError?.error}`;
          exitCode = 1;
          break;
        }
      }
    }

    if (status === "succeeded") {
      if (isSyntheticFallback) {
        const fallbackResult = await runSyntheticFallbackAttempt({
          serverUrl,
          options,
          assignment,
          flakeRef,
          substituterArgs,
          exec,
          readMetrics,
          readFileText,
          fileExists,
          reporter,
          fetchImpl,
          now,
          sleep: deps.sleep,
          writeStderr,
        });
        status = fallbackResult.status;
        failureKind = fallbackResult.failureKind;
        failureMessage = fallbackResult.failureMessage;
        exitCode = fallbackResult.exitCode;
        outputs = fallbackResult.outputs;
        unfinishedDrvPaths = fallbackResult.unfinishedDrvPaths;
        metrics = fallbackResult.metrics;
        pushed = fallbackResult.pushed;
      } else {
        const installable = assignment.drvPath.endsWith(".drv")
          ? `${assignment.drvPath}^*`
          : `${flakeRef}#${assignment.attrPath}`;
        let buildStdout = "";
        const buildResult = await exec({
          command: "nix",
          args: [
            "build",
            "--no-link",
            "--print-out-paths",
            "--log-format",
            "internal-json",
            ...substituterArgs,
            installable,
          ],
          onStdout: (chunk) => {
            buildStdout += chunk;
          },
          onStderr: (chunk) => reporter.pushText(chunk, "stderr"),
        });
        metrics = await readMetrics();
        exitCode = buildResult.exitCode;

        if (buildResult.exitCode !== 0 || buildResult.signal !== null) {
          failureKind =
            metrics?.oomKilled === true || buildResult.signal === "SIGKILL"
              ? "oom"
              : (classifyNixFailure(reporter.getTailText(), buildResult.exitCode) ?? "drv_failed");
          status = mapFailureKindToAttemptStatus(failureKind);
          failureMessage = `nix build exited with code ${buildResult.exitCode ?? buildResult.signal ?? "unknown"}`;
        } else {
          const outPaths = extractStorePaths(buildStdout);
          outputs = outPaths.map((outPath, index) => ({
            name: index === 0 ? "out" : `out-${index}`,
            outPath,
          }));
          const pushResult = await pushEligibleOutputs({
            trustTier: assignment.trustTier,
            writeCredentials: assignment.writeCredentials,
            outPaths,
            exec,
            reporter,
          });
          if (!pushResult.ok) {
            status = "infra_error";
            failureKind = "substituter_error";
            failureMessage = pushResult.failureMessage ?? "cache push failed";
            exitCode = pushResult.exitCode ?? 1;
            pushed = false;
          } else {
            pushed = pushResult.pushed;
          }
        }
      }
    }
  } catch (error) {
    // Always report post-claim failures so the server never leaves an attempt stranded in running
    failureKind = classifyNixFailure(reporter.getTailText()) ?? "dispatch_error";
    status = "infra_error";
    failureMessage = error instanceof Error ? error.message : String(error);
    exitCode = 1;
    reporter.pushText(`${failureMessage}\n`, "stderr");
  } finally {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
    }
    await reporter.close();
  }

  await sendAttemptComplete({
    serverUrl,
    token: options.claimToken,
    status,
    failureKind,
    failureMessage,
    exitCode,
    outputs,
    unfinishedDrvPaths,
    finishedAt: now(),
    fetchImpl,
    sleep: deps.sleep,
  });

  return {
    attemptId: assignment.attemptId,
    status,
    failureKind,
    failureMessage,
    exitCode,
    outputs,
    metrics,
    pushed,
  };
}
