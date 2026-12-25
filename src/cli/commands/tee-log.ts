import { BatchLogReporter, maxLogChunkBytes, normalizeHttpUrl } from "../client/reporter.ts";
import type { LogPostTarget, LogStreamName } from "../client/reporter.ts";

export interface TeeLogOptions {
  serverUrl?: string;
  evaluationId?: string;
  buildId?: string;
  drvPath?: string;
  attemptId?: string;
  token?: string;
  mode?: "ingest" | "attempt";
  stream?: LogStreamName;
  chunkBytes?: number;
  flushIntervalMs?: number;
}

export interface TeeLogDeps {
  input?: AsyncIterable<Uint8Array | string>;
  writeStdout?: (text: string) => void;
  writeStderr?: (text: string) => void;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

function buildTarget(options: TeeLogOptions): LogPostTarget | undefined {
  if (!options.serverUrl) {
    return undefined;
  }
  const serverUrl = normalizeHttpUrl(options.serverUrl);
  if (!options.token) {
    throw new Error("A bearer or claim token is required when --server is set");
  }
  const mode = options.mode ?? (options.evaluationId ? "ingest" : "attempt");
  if (mode === "ingest") {
    if (!options.evaluationId) {
      throw new Error("--evaluation-id is required in ingest mode");
    }
    return {
      kind: "ingest",
      serverUrl,
      evaluationId: options.evaluationId,
      token: options.token,
      buildId: options.buildId,
      drvPath: options.drvPath,
      attemptId: options.attemptId,
    };
  }
  return {
    kind: "attempt",
    serverUrl,
    token: options.token,
  };
}

export async function runTeeLogCommand(
  options: TeeLogOptions,
  deps: TeeLogDeps = {},
): Promise<{ tailText: string }> {
  const writeStdout = deps.writeStdout ?? ((text) => process.stdout.write(text));
  const writeStderr = deps.writeStderr ?? ((text) => process.stderr.write(text));
  const input = deps.input ?? process.stdin;
  const stream = options.stream ?? "stdout";
  const target = buildTarget(options);

  const reporter = new BatchLogReporter({
    target,
    maxChunkBytes: options.chunkBytes ?? maxLogChunkBytes,
    flushIntervalMs: options.flushIntervalMs,
    fetchImpl: deps.fetchImpl,
    sleep: deps.sleep,
    now: deps.now,
    onEcho: (text, lineStream) => {
      if (lineStream === "stderr") {
        writeStderr(text);
      } else {
        writeStdout(text);
      }
    },
    onError: (error) => {
      writeStderr(
        `unici tee-log warning: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    },
  });

  const decoder = new TextDecoder();
  reporter.startTimer();
  try {
    for await (const chunk of input) {
      const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      reporter.pushText(text, stream);
      await reporter.flushIfReady();
    }
    const trailing = decoder.decode();
    if (trailing.length > 0) {
      reporter.pushText(trailing, stream);
    }
  } finally {
    await reporter.close();
  }
  return { tailText: reporter.getTailText() };
}
