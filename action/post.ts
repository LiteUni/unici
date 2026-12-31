import { createReadStream } from "node:fs";
import { access } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  BatchLogReporter,
  formatHttpErrorMessage,
  maxLogChunkBytes,
  postJsonWithRetry,
} from "../src/cli/client/reporter.ts";
import { classifyNixFailure } from "../src/shared/nix-log.ts";
import type { FailureKind } from "../src/shared/protocol.ts";
import {
  fetchGitHubOidcToken,
  getActionInput,
  normalizeJobStatus,
  readActionState,
  type ActionJobStatus,
  type ActionState,
} from "./common.ts";

export interface ActionPostDeps {
  env?: Readonly<Record<string, string | undefined>>;
  fetchImpl?: typeof fetch;
  readState?: (path: string) => Promise<ActionState>;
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

export async function runActionPost(deps: ActionPostDeps = {}): Promise<ActionPostResult> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const readState = deps.readState ?? readActionState;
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

  const failureKind = classifyNixFailure(tailText);
  const { status, missingStatus } = resolveFinalStatus({
    stateStatus: state.finalStatus,
    envStatus: env.UNICI_JOB_STATUS,
    inputStatus: getActionInput("job-status", env),
    failureKind,
    log,
  });
  const evalError =
    status === "succeeded"
      ? null
      : missingStatus
        ? missingStatusMessage
        : failureKind !== null
          ? `Job ${status} (${failureKind})`
          : `Job ${status}`;

  const isJobMode = state.mode === "job" && state.buildId !== undefined;
  let event: Record<string, unknown> | null = null;
  if (isJobMode) {
    const buildStatus =
      status === "succeeded" ? "succeeded" : status === "cancelled" ? "cancelled" : "failed_build";
    event = {
      buildId: state.buildId,
      status: buildStatus,
      stream: "system",
      timestamp: now(),
    };
    if (status !== "succeeded") {
      event.failureMessage = evalError;
      if (failureKind !== null) {
        event.failureKind = failureKind;
      }
    }
  } else if (status !== "succeeded" && failureKind !== null) {
    event = {
      stream: "system",
      failureKind,
      failureMessage: evalError,
      timestamp: now(),
    };
    if (state.attemptId !== undefined) {
      event.attemptId = state.attemptId;
    }
  }

  if (event !== null) {
    try {
      const eventResponse = await postJsonWithRetry({
        url: `${state.serverUrl}/api/v1/ingest/events`,
        bearerToken: oidcToken,
        body: {
          evaluationId: state.evaluationId,
          events: [event],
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
