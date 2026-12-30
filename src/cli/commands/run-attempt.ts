import { spawn } from "node:child_process";
import * as v from "valibot";
import { parseNixEvalJobsOutput } from "../../shared/nix-eval.ts";
import { classifyNixFailure } from "../../shared/nix-log.ts";
import {
  claimAttemptResponseSchema,
  type CacheWriteCredentials,
  type FailureKind,
} from "../../shared/protocol.ts";
import { BatchLogReporter, normalizeHttpUrl, postJsonWithRetry } from "../client/reporter.ts";
import { readCgroupMetrics, type CgroupMetrics } from "../metrics/cgroup.ts";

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
  flakeRef: v.optional(v.string()),
  preEvaluated: v.optional(v.boolean()),
});

export type ClaimAssignment = v.InferOutput<typeof extendedClaimResponseSchema>;

export interface RunAttemptOptions {
  serverUrl: string;
  attemptId: string;
  claimToken: string;
  flakeRef?: string;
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

export async function runAttemptCommand(
  options: RunAttemptOptions,
  deps: RunAttemptDeps = {},
): Promise<RunAttemptResult> {
  const serverUrl = normalizeHttpUrl(options.serverUrl);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const exec = deps.exec ?? defaultExec;
  const readMetrics = deps.readMetrics ?? (() => readCgroupMetrics({ diskPath: options.diskPath }));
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
        status = "build_error";
        failureKind = "drv_failed";
        failureMessage = `Cannot build synthetic derivation ${assignment.drvPath} with nix build; configure a job-level workflow or Nix derivation target`;
        exitCode = 1;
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

          // Never push outputs for untrusted PR attempts even if credentials appear unexpectedly
          const eligibleWriteCredentials = (assignment.writeCredentials ?? []).filter(
            (cred) => cred.scope === "main",
          );
          if (
            assignment.trustTier === "trusted_only" &&
            eligibleWriteCredentials.length > 0 &&
            outPaths.length > 0
          ) {
            for (const credentials of eligibleWriteCredentials) {
              const pushResult = await pushCacheOutputs({
                credentials,
                outPaths,
                exec,
                reporter,
              });
              if (pushResult.exitCode !== 0 || pushResult.signal !== null) {
                status = "infra_error";
                failureKind = "substituter_error";
                failureMessage = `${credentials.kind} push exited with code ${pushResult.exitCode ?? pushResult.signal ?? "unknown"}`;
                exitCode = pushResult.exitCode;
                pushed = false;
                break;
              }
              pushed = true;
            }
          }
        }
      }
    }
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
