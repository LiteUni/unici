import { createReadStream } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  BatchLogReporter,
  classifyNixFailure,
  formatHttpErrorMessage,
  maxLogChunkBytes,
  parseNixEvalJobsOutput,
  postJsonWithRetry,
  type FailureKind,
} from "@unici/shared";
import {
  fetchGitHubOidcToken,
  getActionInput,
  normalizeJobStatus,
  readActionState,
  type ActionJobStatus,
  type ActionState,
} from "./common.ts";

const maxEventsPerRequest = 100;

export interface ActionPostDeps {
  env?: Readonly<Record<string, string | undefined>>;
  fetchImpl?: typeof fetch;
  readState?: (path: string) => Promise<ActionState>;
  readFileText?: (path: string) => Promise<string>;
  openLogStream?: (path: string) => AsyncIterable<Uint8Array | string> | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

export interface ActionPostResult {
  skipped: boolean;
  evaluationId?: string;
  status?: "succeeded" | "failed" | "cancelled";
  failureKind?: FailureKind | null;
}

const missingStatusMessage =
  "Job status not reported (add LiteUni/unici/status with if: always() or set UNICI_JOB_STATUS)";

const statusSeverity: Record<ActionJobStatus, number> = {
  succeeded: 0,
  cancelled: 1,
  failed: 2,
};

function resolveFinalStatus(params: {
  stateStatus: ActionJobStatus | undefined;
  envStatus: string | undefined;
  inputStatus: string | undefined;
  failureKind: FailureKind | null;
  log: (message: string) => void;
}): { status: ActionJobStatus; missingStatus: boolean } {
  const normalizedEnv = normalizeJobStatus(params.envStatus);
  // Combine status sources by severity so an earlier "succeeded" cannot mask a later "failed" or "cancelled"
  if (params.stateStatus !== undefined && normalizedEnv !== undefined) {
    return {
      status:
        statusSeverity[normalizedEnv] > statusSeverity[params.stateStatus]
          ? normalizedEnv
          : params.stateStatus,
      missingStatus: false,
    };
  }
  if (params.stateStatus !== undefined) {
    return { status: params.stateStatus, missingStatus: false };
  }
  if (normalizedEnv !== undefined) {
    return { status: normalizedEnv, missingStatus: false };
  }
  if (params.inputStatus !== undefined) {
    params.log(
      "::warning::job-status input on main is evaluated before later steps run; prefer LiteUni/unici/status with if: always() or set UNICI_JOB_STATUS",
    );
    const normalizedInput = normalizeJobStatus(params.inputStatus);
    if (normalizedInput !== undefined) {
      return { status: normalizedInput, missingStatus: false };
    }
  }
  if (params.failureKind !== null) {
    return { status: "failed", missingStatus: false };
  }
  params.log(`::warning::${missingStatusMessage}`);
  return { status: "failed", missingStatus: true };
}

function isFileNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

async function defaultOpenLogStream(path: string): Promise<AsyncIterable<Uint8Array> | null> {
  try {
    await access(path);
    return createReadStream(path);
  } catch {
    return null;
  }
}

function classifyPostFailure(tailText: string): FailureKind | null {
  const classified = classifyNixFailure(tailText);
  if (classified !== null && classified !== "drv_failed") {
    return classified;
  }
  const lower = tailText.toLowerCase();
  if (
    lower.includes("exceeded the maximum execution time") ||
    (lower.includes("exceeded its ") && lower.includes("-minute budget"))
  ) {
    return "execution_timeout";
  }
  return classified;
}

async function readOptionalFileText(
  path: string,
  readFileText: (filePath: string) => Promise<string>,
): Promise<string | null> {
  try {
    return await readFileText(path);
  } catch (error) {
    if (isFileNotFoundError(error)) {
      return null;
    }
    throw error;
  }
}

export async function runActionPost(deps: ActionPostDeps = {}): Promise<ActionPostResult> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const readState = deps.readState ?? readActionState;
  const readFileText = deps.readFileText ?? ((path) => readFile(path, "utf8"));
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((message) => console.log(message));

  const stateFile = env.UNICI_STATE_FILE;
  if (!stateFile) {
    log("unici post: no UNICI_STATE_FILE found, skipping completion report");
    return { skipped: true };
  }

  let state: ActionState;
  try {
    state = await readState(stateFile);
  } catch (error) {
    if (isFileNotFoundError(error)) {
      log(`unici post: state file ${stateFile} not found, skipping completion report`);
      return { skipped: true };
    }
    throw new Error(
      `unici post: failed to parse state file ${stateFile}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const oidcToken = await fetchGitHubOidcToken({
    requestUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL,
    requestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    audience: state.oidcAudience,
    fetchImpl,
  });

  let tailText = "";
  let deferredError: unknown = null;
  if (state.buildLogFile) {
    try {
      const stream = deps.openLogStream
        ? deps.openLogStream(state.buildLogFile)
        : await defaultOpenLogStream(state.buildLogFile);
      if (stream !== null) {
        const reporter = new BatchLogReporter({
          target: {
            kind: "ingest",
            serverUrl: state.serverUrl,
            evaluationId: state.evaluationId,
            token: oidcToken,
            buildId: state.buildId,
            attemptId: state.attemptId,
          },
          maxChunkBytes: maxLogChunkBytes,
          fetchImpl,
          sleep: deps.sleep,
          now,
        });
        const decoder = new TextDecoder();
        try {
          for await (const chunk of stream) {
            const text =
              typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
            reporter.pushText(text, "stdout");
            await reporter.flushIfReady();
          }
          const trailing = decoder.decode();
          if (trailing.length > 0) {
            reporter.pushText(trailing, "stdout");
          }
        } finally {
          await reporter.close();
        }
        tailText = reporter.getTailText();
      }
    } catch (error) {
      deferredError = error;
    }
  }

  const failureKind = classifyPostFailure(tailText);
  const resolved = resolveFinalStatus({
    stateStatus: state.finalStatus,
    envStatus: env.UNICI_JOB_STATUS,
    inputStatus: getActionInput("job-status", env),
    failureKind,
    log,
  });
  let status = resolved.status;
  const { missingStatus } = resolved;
  let evalError: string | null =
    status === "succeeded"
      ? null
      : missingStatus
        ? missingStatusMessage
        : failureKind !== null
          ? `Job ${status} (${failureKind})`
          : `Job ${status}`;

  const isJobMode = state.mode === "job" && state.buildId !== undefined;
  const eventsToPost: Record<string, unknown>[] = [];
  if (isJobMode) {
    const buildStatus =
      status === "succeeded" ? "succeeded" : status === "cancelled" ? "cancelled" : "failed_build";
    const jobEvent: Record<string, unknown> = {
      buildId: state.buildId,
      status: buildStatus,
      stream: "system",
      timestamp: now(),
    };
    if (status !== "succeeded") {
      jobEvent.failureMessage = evalError;
      if (failureKind !== null) {
        jobEvent.failureKind = failureKind;
      }
    }
    eventsToPost.push(jobEvent);
  } else {
    if (state.builtOutputsFile && (state.targetDerivations !== undefined || state.targetsFile)) {
      try {
        const rawBuiltOutputs = await readOptionalFileText(state.builtOutputsFile, readFileText);
        let expectedTargets: Array<{
          drvPath: string;
          attrPath: string;
          outPaths: string[];
        }> | null = null;
        if (rawBuiltOutputs !== null) {
          if (state.targetDerivations !== undefined) {
            expectedTargets = state.targetDerivations;
          } else if (state.targetsFile) {
            const rawTargets = await readOptionalFileText(state.targetsFile, readFileText);
            if (rawTargets !== null) {
              expectedTargets = parseNixEvalJobsOutput(rawTargets).builds.map((target) => ({
                drvPath: target.drvPath,
                attrPath: target.attrPath,
                outPaths: target.outputs.map((output) => output.outPath),
              }));
            }
          }
        }
        if (rawBuiltOutputs !== null && expectedTargets !== null) {
          const builtOutPaths = new Set(
            rawBuiltOutputs
              .split("\n")
              .map((line) => line.trim())
              .filter((line) => line.startsWith("/nix/store/")),
          );
          const skippedDrvPaths = new Set(state.skipStatusDrvPaths ?? []);
          const timestamp = now();
          for (const target of expectedTargets) {
            if (target.outPaths.length === 0 || skippedDrvPaths.has(target.drvPath)) {
              continue;
            }
            const allBuilt = target.outPaths.every((outPath) => builtOutPaths.has(outPath));
            if (allBuilt) {
              eventsToPost.push({
                drvPath: target.drvPath,
                status: "succeeded",
                stream: "system",
                timestamp,
              });
            } else {
              const missStatus = status === "cancelled" ? "cancelled" : "failed_build";
              const missEvent: Record<string, unknown> = {
                drvPath: target.drvPath,
                status: missStatus,
                stream: "system",
                timestamp,
              };
              if (missStatus === "failed_build") {
                if (status === "succeeded") {
                  status = "failed";
                  evalError ??= `Missing realised output(s) for ${target.attrPath}`;
                }
                if (failureKind !== null) {
                  missEvent.failureKind = failureKind;
                  missEvent.failureMessage = evalError;
                } else {
                  missEvent.failureMessage = `Missing realised output(s) for ${target.attrPath}`;
                }
              }
              eventsToPost.push(missEvent);
            }
          }
        }
      } catch (error) {
        if (deferredError === null) {
          deferredError = error;
        }
      }
    }
    if (status !== "succeeded" && failureKind !== null) {
      const evalFailureEvent: Record<string, unknown> = {
        stream: "system",
        failureKind,
        failureMessage: evalError,
        timestamp: now(),
      };
      if (state.attemptId !== undefined) {
        evalFailureEvent.attemptId = state.attemptId;
      }
      eventsToPost.push(evalFailureEvent);
    }
  }

  for (let offset = 0; offset < eventsToPost.length; offset += maxEventsPerRequest) {
    const batch = eventsToPost.slice(offset, offset + maxEventsPerRequest);
    try {
      const eventResponse = await postJsonWithRetry({
        url: `${state.serverUrl}/api/v1/ingest/events`,
        bearerToken: oidcToken,
        body: {
          evaluationId: state.evaluationId,
          events: batch,
        },
        fetchImpl,
        sleep: deps.sleep,
      });
      if (!eventResponse.ok) {
        throw new Error(
          await formatHttpErrorMessage("POST /api/v1/ingest/events failed", eventResponse),
        );
      }
    } catch (error) {
      if (deferredError === null) {
        deferredError = error;
      }
    }
  }

  if (state.finalize === false && status === "succeeded") {
    if (deferredError !== null) {
      throw deferredError;
    }
    log(`unici keeping evaluation ${state.evaluationId} open for downstream build jobs`);
    return {
      skipped: false,
      evaluationId: state.evaluationId,
      status,
      failureKind,
    };
  }

  const completeResponse = await postJsonWithRetry({
    url: `${state.serverUrl}/api/v1/ingest/complete`,
    bearerToken: oidcToken,
    body: {
      evaluationId: state.evaluationId,
      ...(isJobMode ? { buildId: state.buildId } : {}),
      status,
      evalError,
      ...(failureKind !== null ? { failureKind } : {}),
      finishedAt: now(),
    },
    fetchImpl,
    sleep: deps.sleep,
  });
  if (!completeResponse.ok) {
    throw new Error(
      await formatHttpErrorMessage("POST /api/v1/ingest/complete failed", completeResponse),
    );
  }
  if (deferredError !== null) {
    throw deferredError;
  }

  log(`unici finalized evaluation ${state.evaluationId} as ${status}`);
  return {
    skipped: false,
    evaluationId: state.evaluationId,
    status,
    failureKind,
  };
}

const isEntryPoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  runActionPost().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
