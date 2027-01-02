import { access, readFile } from "node:fs/promises";
import * as v from "valibot";
import {
  BatchLogReporter,
  claimAttemptResponseSchema,
  normalizeHttpUrl,
  postJsonWithRetry,
  type CacheWriteCredentials,
  type FailureKind,
} from "@unici/shared";
import { readCgroupMetrics, type CgroupMetrics } from "../../metrics/cgroup.ts";
import { classifyUnexpectedFailure } from "./failure-classifier.ts";
import { startHeartbeatLoop } from "./heartbeat-loop.ts";
import {
  buildSubstituterArgs,
  defaultExec,
  runEvalTargets,
  runStandardNixBuild,
  runSyntheticFallbackAttempt,
  type ExecFn,
} from "./nix-build.ts";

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

async function defaultFileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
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
  const heartbeat = startHeartbeatLoop({
    serverUrl,
    token: options.claimToken,
    intervalSec: assignment.heartbeatIntervalSec,
    initialDiskUsedBytes: baselineMetrics?.diskUsedBytes,
    readMetrics,
    fetchImpl,
    now,
    sleep: deps.sleep,
    writeStderr,
  });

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
  let deferredLogError: unknown = null;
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
      const evalOutcome = await runEvalTargets({
        flakeRef,
        attrRoots: options.attrRoots,
        substituterArgs,
        exec,
        readMetrics,
        reporter,
      });
      if (!evalOutcome.ok) {
        status = evalOutcome.status;
        failureKind = evalOutcome.failureKind;
        failureMessage = evalOutcome.failureMessage;
        exitCode = evalOutcome.exitCode;
        metrics = evalOutcome.metrics;
      }
    }

    if (status === "succeeded") {
      const outcome = isSyntheticFallback
        ? await runSyntheticFallbackAttempt({
            serverUrl,
            claimToken: options.claimToken,
            command: options.command,
            attrRoots: options.attrRoots,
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
          })
        : await runStandardNixBuild({
            drvPath: assignment.drvPath,
            attrPath: assignment.attrPath,
            flakeRef,
            substituterArgs,
            trustTier: assignment.trustTier,
            writeCredentials: assignment.writeCredentials,
            exec,
            readMetrics,
            reporter,
          });
      status = outcome.status;
      failureKind = outcome.failureKind;
      failureMessage = outcome.failureMessage;
      exitCode = outcome.exitCode;
      outputs = outcome.outputs;
      unfinishedDrvPaths = outcome.unfinishedDrvPaths;
      metrics = outcome.metrics;
      pushed = outcome.pushed;
    }
  } catch (error) {
    // Always report post-claim failures so the server never leaves an attempt stranded in running
    failureKind = classifyUnexpectedFailure(reporter.getTailText());
    status = "infra_error";
    failureMessage = error instanceof Error ? error.message : String(error);
    exitCode = 1;
    reporter.pushText(`${failureMessage}\n`, "stderr");
  } finally {
    heartbeat.stop();
    try {
      await reporter.close();
    } catch (error) {
      deferredLogError = error;
    }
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

  if (deferredLogError !== null) {
    throw deferredLogError;
  }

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
