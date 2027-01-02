import {
  normalizeHttpUrl,
  type BatchLogReporter,
  type CacheWriteCredentials,
  type TrustTier,
} from "@unici/shared";
import type { ExecCommandResult, ExecFn } from "./nix-build.ts";

export async function pushCacheOutputs(params: {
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

export async function pushEligibleOutputs(params: {
  trustTier: TrustTier;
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
