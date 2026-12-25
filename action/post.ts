import { createReadStream } from "node:fs";
import { access } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  BatchLogReporter,
  maxLogChunkBytes,
  postJsonWithRetry,
} from "../src/cli/client/reporter.ts";
import { classifyNixFailure } from "../src/shared/nix-log.ts";
import type { FailureKind } from "../src/shared/protocol.ts";
import {
  fetchGitHubOidcToken,
  getActionInput,
  readActionState,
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

function parseFinalStatus(
  raw: string | undefined,
  failureKind: FailureKind | null,
): "succeeded" | "failed" | "cancelled" {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "success" || normalized === "succeeded") {
    return "succeeded";
  }
  if (normalized === "failure" || normalized === "failed") {
    return "failed";
  }
  if (normalized === "cancelled" || normalized === "canceled") {
    return "cancelled";
  }
  return failureKind !== null ? "failed" : "succeeded";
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
  } catch {
    log(`unici post: unable to read state file ${stateFile}, skipping completion report`);
    return { skipped: true };
  }

  const oidcToken = await fetchGitHubOidcToken({
    requestUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL,
    requestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    audience: state.oidcAudience,
    fetchImpl,
  });

  let tailText = "";
  if (state.buildLogFile) {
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
          const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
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
  }

  const rawStatus = getActionInput("job-status", env) ?? env.UNICI_JOB_STATUS;
  const failureKind = classifyNixFailure(tailText);
  const status = parseFinalStatus(rawStatus, failureKind);
  const evalError =
    status === "succeeded"
      ? null
      : failureKind !== null
        ? `Job ${status} (${failureKind})`
        : `Job ${status}`;

  if (status !== "succeeded" && failureKind !== null) {
    const event: Record<string, unknown> = {
      stream: "system",
      failureKind,
      failureMessage: evalError,
      timestamp: now(),
    };
    if (state.attemptId !== undefined) {
      event.attemptId = state.attemptId;
    }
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
      throw new Error(`POST /api/v1/ingest/events failed: HTTP ${eventResponse.status}`);
    }
  }

  const completeResponse = await postJsonWithRetry({
    url: `${state.serverUrl}/api/v1/ingest/complete`,
    bearerToken: oidcToken,
    body: {
      evaluationId: state.evaluationId,
      status,
      evalError,
      ...(failureKind !== null ? { failureKind } : {}),
      finishedAt: now(),
    },
    fetchImpl,
    sleep: deps.sleep,
  });
  if (!completeResponse.ok) {
    throw new Error(`POST /api/v1/ingest/complete failed: HTTP ${completeResponse.status}`);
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
