import { spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as v from "valibot";
import {
  applyScheduledTargetsOverlay,
  formatHttpErrorMessage,
  normalizeHttpUrl,
  parseNixEvalJobsOutput,
  postJsonWithRetry,
  type IngestPlanBuild,
} from "@unici/shared";
import {
  actionModeSchema,
  appendGithubKeyValues,
  fetchGitHubOidcToken,
  getActionInput,
  inferJobsetName,
  inferPrNumber,
  inferRunnerSystem,
  inferTrustTier,
  parseBooleanInput,
  splitListInput,
  writeActionState,
  type ActionMode,
  type ActionState,
  type ResolvedActionMode,
} from "./common.ts";

const maxFlakeLockBytes = 524_288;
const textEncoder = new TextEncoder();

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
  fileExists?: (path: string) => Promise<boolean>;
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
  builds: v.optional(
    v.array(
      v.looseObject({
        id: v.pipe(v.string(), v.minLength(1)),
        drvPath: v.string(),
        currentAttemptId: v.optional(v.nullable(v.string())),
      }),
    ),
  ),
});

export interface ActionMainResult {
  evaluationId: string;
  attemptId: string | undefined;
  buildId: string | undefined;
  resolvedMode: ResolvedActionMode;
  stateFile: string;
  buildCount: number;
}

async function defaultFileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function resolveActionMode(params: {
  mode: ActionMode;
  targetsFile: string | undefined;
  flakeRef: string;
  fileExists: (path: string) => Promise<boolean>;
}): Promise<ResolvedActionMode> {
  if (params.mode === "nix" || params.mode === "job") {
    return params.mode;
  }
  if (params.targetsFile) {
    return "nix";
  }
  if (
    !params.flakeRef.includes(":") &&
    (await params.fileExists(join(params.flakeRef, "flake.nix")))
  ) {
    return "nix";
  }
  return "job";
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
  const fileExists = deps.fileExists ?? defaultFileExists;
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
  const rawMode = getActionInput("mode", env) ?? "auto";
  const modeParsed = v.safeParse(actionModeSchema, rawMode);
  if (!modeParsed.success) {
    throw new Error(`Invalid input mode: "${rawMode}" (expected auto, nix, or job)`);
  }
  const targetsFile = getActionInput("targets-file", env);
  const scheduledTargetsFile = getActionInput("scheduled-targets-file", env);
  const builtOutputsFile = getActionInput("built-outputs-file", env);
  const finalize = parseBooleanInput(getActionInput("finalize", env), true, "finalize");
  const attrRoots = splitListInput(getActionInput("attr-roots", env));
  const cacheUrls = splitListInput(getActionInput("cache-urls", env));
  const buildLogFile = getActionInput("build-log-file", env);
  const flakeRef = getActionInput("flake-ref", env) ?? ".";
  const resolvedMode = await resolveActionMode({
    mode: modeParsed.output,
    targetsFile,
    flakeRef,
    fileExists,
  });
  const jobName =
    resolvedMode === "job"
      ? (getActionInput("job-name", env) ?? env.GITHUB_JOB ?? "default")
      : undefined;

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
  let syntheticDrvPath: string | undefined;
  if (resolvedMode === "job") {
    const resolvedJobName = jobName ?? "default";
    syntheticDrvPath = `job:gha:${env.GITHUB_RUN_ID ?? "local"}:${env.GITHUB_RUN_ATTEMPT ?? "1"}:${resolvedJobName}`;
    builds = [
      {
        attrPath: resolvedJobName,
        system: inferRunnerSystem(env),
        drvPath: syntheticDrvPath,
        nixName: resolvedJobName,
        isCached: false,
        priority: 100,
        dependsOnDrvPaths: [],
        outputs: [],
      },
    ];
  } else if (targetsFile) {
    const rawTargets = await readFileText(targetsFile);
    const parsed = parseNixEvalJobsOutput(rawTargets);
    if (parsed.errors.length > 0) {
      const first = parsed.errors[0];
      throw new Error(`Evaluation target error in ${first?.attrPath}: ${first?.error}`);
    }
    if (scheduledTargetsFile) {
      const rawScheduled = await readFileText(scheduledTargetsFile);
      const parsedScheduled = parseNixEvalJobsOutput(rawScheduled);
      if (parsedScheduled.errors.length > 0) {
        const first = parsedScheduled.errors[0];
        throw new Error(`Scheduled target error in ${first?.attrPath}: ${first?.error}`);
      }
      builds = applyScheduledTargetsOverlay(parsed.builds, parsedScheduled.builds);
    } else {
      builds = parsed.builds;
    }
  } else {
    builds = await evaluateWithNixEvalJobs({
      flakeRef,
      attrRoots,
      cacheUrls,
      exec,
    });
  }

  let flakeLock: string | undefined;
  if (resolvedMode === "nix" && !flakeRef.includes(":")) {
    const lockPath = join(flakeRef, "flake.lock");
    if (await fileExists(lockPath)) {
      const rawLock = await readFileText(lockPath);
      if (textEncoder.encode(rawLock).byteLength <= maxFlakeLockBytes) {
        flakeLock = rawLock;
      }
    }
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
      flakeRef: resolvedMode === "job" ? null : flakeRef,
      ...(flakeLock !== undefined ? { flakeLock } : {}),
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
    throw new Error(await formatHttpErrorMessage("POST /api/v1/ingest/plan failed", planResponse));
  }
  const planPayload = v.parse(ingestPlanResponseSchema, await planResponse.json());
  const buildId =
    syntheticDrvPath !== undefined
      ? planPayload.builds?.find((entry) => entry.drvPath === syntheticDrvPath)?.id
      : undefined;
  const skipStatusDrvPaths = (planPayload.builds ?? [])
    .filter((entry) => entry.currentAttemptId !== null && entry.currentAttemptId !== undefined)
    .map((entry) => entry.drvPath);
  const skipStatusDrvPathSet = new Set(skipStatusDrvPaths);
  const targetDerivations =
    resolvedMode === "nix"
      ? builds
          .filter(
            (entry) =>
              !entry.isCached &&
              entry.outputs.length > 0 &&
              !skipStatusDrvPathSet.has(entry.drvPath),
          )
          .map((entry) => ({
            drvPath: entry.drvPath,
            attrPath: entry.attrPath,
            outPaths: entry.outputs.map((output) => output.outPath),
          }))
      : undefined;

  const stateFile = join(env.RUNNER_TEMP ?? tmpdir(), `unici-state-${crypto.randomUUID()}.json`);
  const state: ActionState = {
    serverUrl,
    oidcAudience,
    evaluationId: planPayload.evaluationId,
    attemptId: planPayload.attemptId,
    buildId,
    mode: resolvedMode,
    jobName,
    projectSlug,
    jobsetName,
    commitSha,
    buildLogFile,
    targetsFile,
    builtOutputsFile,
    finalize,
    ...(skipStatusDrvPaths.length > 0 ? { skipStatusDrvPaths } : {}),
    ...(targetDerivations !== undefined ? { targetDerivations } : {}),
    cacheUrls,
    createdAt: now(),
  };
  await writeState(stateFile, state);

  const envEntries: Record<string, string> = {
    UNICI_STATE_FILE: stateFile,
    UNICI_EVAL_ID: planPayload.evaluationId,
    UNICI_RESOLVED_MODE: resolvedMode,
  };
  if (planPayload.attemptId !== undefined) {
    envEntries.UNICI_ATTEMPT_ID = planPayload.attemptId;
  }
  if (buildId !== undefined) {
    envEntries.UNICI_BUILD_ID = buildId;
  }
  if (env.GITHUB_ENV) {
    await appendEnv(env.GITHUB_ENV, envEntries);
  }
  if (env.GITHUB_OUTPUT) {
    await appendOutput(env.GITHUB_OUTPUT, {
      "evaluation-id": planPayload.evaluationId,
      "build-id": buildId ?? "",
      "resolved-mode": resolvedMode,
      "state-file": stateFile,
    });
  }

  log(
    `unici registered evaluation ${planPayload.evaluationId} in ${resolvedMode} mode (${builds.length} build(s))`,
  );
  return {
    evaluationId: planPayload.evaluationId,
    attemptId: planPayload.attemptId,
    buildId,
    resolvedMode,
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
