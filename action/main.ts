import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as v from "valibot";
import { normalizeHttpUrl, postJsonWithRetry } from "../src/cli/client/reporter.ts";
import { parseNixEvalJobsOutput, type IngestPlanBuild } from "../src/shared/nix-eval.ts";
import {
  appendGithubKeyValues,
  fetchGitHubOidcToken,
  getActionInput,
  inferJobsetName,
  inferPrNumber,
  inferTrustTier,
  splitListInput,
  writeActionState,
  type ActionState,
} from "./common.ts";

export interface ExecCaptureResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type ExecCaptureFn = (
  command: string,
  args: readonly string[],
) => Promise<ExecCaptureResult>;

export interface ActionMainDeps {
  env?: Readonly<Record<string, string | undefined>>;
  fetchImpl?: typeof fetch;
  exec?: ExecCaptureFn;
  readFileText?: (path: string) => Promise<string>;
  writeState?: (path: string, state: ActionState) => Promise<void>;
  appendEnv?: (filePath: string, entries: Readonly<Record<string, string>>) => Promise<void>;
  appendOutput?: (filePath: string, entries: Readonly<Record<string, string>>) => Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

const ingestPlanResponseSchema = v.looseObject({
  evaluationId: v.pipe(v.string(), v.minLength(1)),
  attemptId: v.optional(v.string()),
});

export interface ActionMainResult {
  evaluationId: string;
  attemptId: string | undefined;
  stateFile: string;
  buildCount: number;
}

const defaultExecCapture: ExecCaptureFn = async (command, args) => {
  return new Promise<ExecCaptureResult>((resolve, reject) => {
    const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ exitCode: code, stdout, stderr });
    });
  });
};

async function evaluateWithNixEvalJobs(params: {
  flakeRef: string;
  attrRoots: readonly string[];
  cacheUrls: readonly string[];
  exec: ExecCaptureFn;
}): Promise<IngestPlanBuild[]> {
  for (const url of params.cacheUrls) {
    if (url.includes(" ") || url.includes("\t") || url.includes("\n")) {
      throw new Error(`Invalid cache URL: ${url}`);
    }
  }
  const substituterArgs =
    params.cacheUrls.length > 0
      ? ["--option", "extra-substituters", params.cacheUrls.join(" ")]
      : [];
  const targets =
    params.attrRoots.length > 0
      ? params.attrRoots.map((root) => `${params.flakeRef}#${root}`)
      : [params.flakeRef];
  const builds: IngestPlanBuild[] = [];

  for (const target of targets) {
    const result = await params.exec("nix-eval-jobs", [
      "--check-cache-status",
      "--constituents",
      "--option",
      "allow-import-from-derivation",
      "false",
      ...substituterArgs,
      "--flake",
      target,
    ]);
    if (result.exitCode !== 0) {
      throw new Error(
        `nix-eval-jobs failed for ${target} (exit ${result.exitCode ?? "signal"}): ${result.stderr.trim()}`,
      );
    }
    const parsed = parseNixEvalJobsOutput(result.stdout);
    if (parsed.errors.length > 0) {
      const first = parsed.errors[0];
      throw new Error(`Evaluation error in ${first?.attrPath}: ${first?.error}`);
    }
    builds.push(...parsed.builds);
  }

  return builds;
}

export async function runActionMain(deps: ActionMainDeps = {}): Promise<ActionMainResult> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const exec = deps.exec ?? defaultExecCapture;
  const readFileText = deps.readFileText ?? ((path) => readFile(path, "utf8"));
  const writeState = deps.writeState ?? writeActionState;
  const appendEnv = deps.appendEnv ?? appendGithubKeyValues;
  const appendOutput = deps.appendOutput ?? appendGithubKeyValues;
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((message) => console.log(message));

  const rawServer = getActionInput("server", env);
  if (!rawServer) {
    throw new Error("Missing required input: server");
  }
  const serverUrl = normalizeHttpUrl(rawServer, "server input");
  const oidcAudience = getActionInput("oidc-audience", env) ?? serverUrl;
  const targetsFile = getActionInput("targets-file", env);
  const attrRoots = splitListInput(getActionInput("attr-roots", env));
  const cacheUrls = splitListInput(getActionInput("cache-urls", env));
  const buildLogFile = getActionInput("build-log-file", env);
  const flakeRef = getActionInput("flake-ref", env) ?? ".";

  const projectSlug = env.GITHUB_REPOSITORY;
  const commitSha = env.GITHUB_SHA;
  if (!projectSlug || !commitSha) {
    throw new Error("GITHUB_REPOSITORY and GITHUB_SHA must be set");
  }
  const jobsetName = inferJobsetName(env);
  const trustTier = await inferTrustTier(env, readFileText);
  const oidcToken = await fetchGitHubOidcToken({
    requestUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL,
    requestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    audience: oidcAudience,
    fetchImpl,
  });

  let builds: IngestPlanBuild[];
  if (targetsFile) {
    const rawTargets = await readFileText(targetsFile);
    const parsed = parseNixEvalJobsOutput(rawTargets);
    if (parsed.errors.length > 0) {
      const first = parsed.errors[0];
      throw new Error(`Evaluation target error in ${first?.attrPath}: ${first?.error}`);
    }
    builds = parsed.builds;
  } else {
    builds = await evaluateWithNixEvalJobs({
      flakeRef,
      attrRoots,
      cacheUrls,
      exec,
    });
  }

  const prNumber = inferPrNumber(env.GITHUB_REF);
  const planResponse = await postJsonWithRetry({
    url: `${serverUrl}/api/v1/ingest/plan`,
    bearerToken: oidcToken,
    body: {
      projectSlug,
      jobsetName,
      commitSha,
      gitRef: env.GITHUB_REF ?? null,
      flakeRef,
      trustTier,
      binding: {
        platform: "github",
        repoFullName: projectSlug,
        workflowRunId: env.GITHUB_RUN_ID ?? null,
        prNumber,
        externalRef: env.GITHUB_RUN_ATTEMPT ? `attempt:${env.GITHUB_RUN_ATTEMPT}` : null,
      },
      builds,
    },
    fetchImpl,
    sleep: deps.sleep,
  });
  if (!planResponse.ok) {
    throw new Error(`POST /api/v1/ingest/plan failed: HTTP ${planResponse.status}`);
  }
  const planPayload = v.parse(ingestPlanResponseSchema, await planResponse.json());

  const stateFile = join(env.RUNNER_TEMP ?? tmpdir(), `unici-state-${crypto.randomUUID()}.json`);
  const state: ActionState = {
    serverUrl,
    oidcAudience,
    evaluationId: planPayload.evaluationId,
    attemptId: planPayload.attemptId,
    projectSlug,
    jobsetName,
    commitSha,
    buildLogFile,
    cacheUrls,
    createdAt: now(),
  };
  await writeState(stateFile, state);

  const envEntries: Record<string, string> = {
    UNICI_STATE_FILE: stateFile,
    UNICI_EVAL_ID: planPayload.evaluationId,
  };
  if (planPayload.attemptId !== undefined) {
    envEntries.UNICI_ATTEMPT_ID = planPayload.attemptId;
  }
  if (env.GITHUB_ENV) {
    await appendEnv(env.GITHUB_ENV, envEntries);
  }
  if (env.GITHUB_OUTPUT) {
    await appendOutput(env.GITHUB_OUTPUT, {
      "evaluation-id": planPayload.evaluationId,
      "state-file": stateFile,
    });
  }

  log(`unici registered evaluation ${planPayload.evaluationId} (${builds.length} build(s))`);
  return {
    evaluationId: planPayload.evaluationId,
    attemptId: planPayload.attemptId,
    stateFile,
    buildCount: builds.length,
  };
}

const isEntryPoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  runActionMain().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
