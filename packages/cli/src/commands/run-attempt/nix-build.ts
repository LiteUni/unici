import { spawn } from "node:child_process";
import { join } from "node:path";
import * as v from "valibot";
import {
  maxLogChunkBytes,
  parseNixEvalJobsOutput,
  parseNixLogLine,
  parseUniciToml,
  postJsonWithRetry,
  renderNixLogEvent,
  splitIntoUtf8Chunks,
  utf8ByteLength,
  type BatchLogReporter,
  type CacheWriteCredentials,
  type FailureKind,
  type IngestPlanBuild,
  type TrustTier,
  type UniciConfig,
} from "@unici/shared";
import type { CgroupMetrics } from "../../metrics/cgroup.ts";
import { NixActivityTracker, sliceEventBatches } from "../tee-log.ts";
import { pushEligibleOutputs } from "./cache-push.ts";
import {
  classifyEvalMessageFailure,
  classifyExecutionFailure,
  mapFailureKindToAttemptStatus,
} from "./failure-classifier.ts";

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

export interface NixOutcome {
  status: "succeeded" | "build_error" | "infra_error" | "cancelled";
  failureKind: FailureKind | null;
  failureMessage: string | null;
  exitCode: number | null;
  outputs: Array<{ name: string; outPath: string }>;
  unfinishedDrvPaths?: string[];
  metrics: CgroupMetrics | undefined;
  pushed: boolean;
}

export interface SyntheticFallbackAssignment {
  attemptId: string;
  projectSlug: string;
  commitSha?: string | null;
  gitRef?: string | null;
  drvPath: string;
  system: string;
  trustTier: TrustTier;
  writeCredentials?: readonly CacheWriteCredentials[];
}

export const defaultExec: ExecFn = async (input) => {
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

export function buildSubstituterArgs(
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

export function extractStorePaths(stdoutText: string): string[] {
  const paths: string[] = [];
  for (const line of stdoutText.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("/nix/store/")) {
      paths.push(trimmed);
    }
  }
  return paths;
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

export async function runEvalTargets(params: {
  flakeRef: string;
  attrRoots: readonly string[] | undefined;
  substituterArgs: readonly string[];
  exec: ExecFn;
  readMetrics: () => Promise<CgroupMetrics | undefined>;
  reporter: BatchLogReporter;
}): Promise<
  | { ok: true }
  | {
      ok: false;
      status: "build_error" | "infra_error";
      failureKind: FailureKind;
      failureMessage: string;
      exitCode: number | null;
      metrics: CgroupMetrics | undefined;
    }
> {
  const targets =
    params.attrRoots && params.attrRoots.length > 0
      ? params.attrRoots.map((root) => `${params.flakeRef}#${root}`)
      : [params.flakeRef];
  for (const target of targets) {
    let evalStdout = "";
    const evalResult = await params.exec({
      command: "nix-eval-jobs",
      args: [
        "--check-cache-status",
        "--constituents",
        "--option",
        "allow-import-from-derivation",
        "false",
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
      const metrics = await params.readMetrics();
      const failureKind = classifyExecutionFailure({
        metrics,
        signal: evalResult.signal,
        exitCode: evalResult.exitCode,
        tailText: params.reporter.getTailText(),
      });
      return {
        ok: false,
        status: mapFailureKindToAttemptStatus(failureKind),
        failureKind,
        failureMessage: `nix-eval-jobs exited with code ${evalResult.exitCode ?? evalResult.signal ?? "unknown"} for ${target}`,
        exitCode: evalResult.exitCode,
        metrics,
      };
    }
    const parsedEval = parseNixEvalJobsOutput(evalStdout);
    if (parsedEval.errors.length > 0) {
      const firstError = parsedEval.errors[0];
      const failureKind = classifyEvalMessageFailure(firstError?.error ?? "");
      return {
        ok: false,
        status: mapFailureKindToAttemptStatus(failureKind),
        failureKind,
        failureMessage: `Evaluation failed for ${firstError?.attrPath}: ${firstError?.error}`,
        exitCode: 1,
        metrics: undefined,
      };
    }
  }
  return { ok: true };
}

export async function runStandardNixBuild(params: {
  drvPath: string;
  attrPath: string;
  flakeRef: string;
  substituterArgs: readonly string[];
  trustTier: TrustTier;
  writeCredentials: readonly CacheWriteCredentials[] | undefined;
  exec: ExecFn;
  readMetrics: () => Promise<CgroupMetrics | undefined>;
  reporter: BatchLogReporter;
}): Promise<NixOutcome> {
  const installable = params.drvPath.endsWith(".drv")
    ? `${params.drvPath}^*`
    : `${params.flakeRef}#${params.attrPath}`;
  let buildStdout = "";
  const buildResult = await params.exec({
    command: "nix",
    args: [
      "build",
      "--no-link",
      "--print-out-paths",
      "--log-format",
      "internal-json",
      ...params.substituterArgs,
      installable,
    ],
    onStdout: (chunk) => {
      buildStdout += chunk;
    },
    onStderr: (chunk) => params.reporter.pushText(chunk, "stderr"),
  });
  const metrics = await params.readMetrics();

  if (buildResult.exitCode !== 0 || buildResult.signal !== null) {
    const failureKind = classifyExecutionFailure({
      metrics,
      signal: buildResult.signal,
      exitCode: buildResult.exitCode,
      tailText: params.reporter.getTailText(),
    });
    return {
      status: mapFailureKindToAttemptStatus(failureKind),
      failureKind,
      failureMessage: `nix build exited with code ${buildResult.exitCode ?? buildResult.signal ?? "unknown"}`,
      exitCode: buildResult.exitCode,
      outputs: [],
      metrics,
      pushed: false,
    };
  }

  const outPaths = extractStorePaths(buildStdout);
  const outputs = outPaths.map((outPath, index) => ({
    name: index === 0 ? "out" : `out-${index}`,
    outPath,
  }));
  const pushResult = await pushEligibleOutputs({
    trustTier: params.trustTier,
    writeCredentials: params.writeCredentials,
    outPaths,
    exec: params.exec,
    reporter: params.reporter,
  });
  if (!pushResult.ok) {
    return {
      status: "infra_error",
      failureKind: "substituter_error",
      failureMessage: pushResult.failureMessage ?? "cache push failed",
      exitCode: pushResult.exitCode ?? 1,
      outputs,
      metrics,
      pushed: false,
    };
  }
  return {
    status: "succeeded",
    failureKind: null,
    failureMessage: null,
    exitCode: buildResult.exitCode,
    outputs,
    metrics,
    pushed: pushResult.pushed,
  };
}

export async function runSyntheticFallbackAttempt(params: {
  serverUrl: string;
  claimToken: string;
  command: string | undefined;
  attrRoots: readonly string[] | undefined;
  assignment: SyntheticFallbackAssignment;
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
}): Promise<NixOutcome> {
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

  const fallbackCommand = params.command ?? repoConfig?.fallback.command;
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
      const failureKind = classifyExecutionFailure({
        metrics,
        signal: cmdResult.signal,
        exitCode: cmdResult.exitCode,
        tailText: params.reporter.getTailText(),
      });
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
  if (params.attrRoots && params.attrRoots.length > 0) {
    for (const root of params.attrRoots) {
      const evaluated = await runEvalRoot(`${params.flakeRef}#${root}`);
      if (!evaluated.ok) {
        const metrics = await params.readMetrics();
        const failureKind = classifyExecutionFailure({
          metrics,
          signal: evaluated.signal,
          exitCode: evaluated.exitCode,
          tailText: params.reporter.getTailText(),
        });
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
          const failureKind = classifyExecutionFailure({
            metrics,
            signal: evaluated.signal,
            exitCode: evaluated.exitCode,
            tailText: params.reporter.getTailText(),
          });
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
      token: params.claimToken,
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
              token: params.claimToken,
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
      ? classifyExecutionFailure({
          metrics,
          signal: buildResult.signal,
          exitCode: buildResult.exitCode,
          tailText: combinedTailText,
        })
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
    token: params.claimToken,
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
