import { spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { actionModeSchema, appendGithubKeyValues, array, boolean, fetchGitHubOidcToken, formatHttpErrorMessage, getActionInput, inferJobsetName, inferPrNumber, inferRunnerSystem, inferTrustTier, ingestPlanBuildSchema, looseObject, minLength, normalizeHttpUrl, optional, parse, pipe, postJsonWithRetry, record, safeParse, splitListInput, string, union, writeActionState } from "./common-106c946b.mjs";
// src/shared/nix-eval.ts
const nixEvalJobSchema = looseObject({
	attr: optional(string()),
	attrPath: optional(union([string(), array(string())])),
	system: optional(string()),
	drvPath: optional(string()),
	outputPath: optional(string()),
	name: optional(string()),
	outputs: optional(record(string(), string())),
	isCached: optional(boolean()),
	cacheStatus: optional(string()),
	constituents: optional(array(string())),
	error: optional(string())
});
function resolveAttrPath(job, hasOutputPath) {
	if (typeof job.attr === "string" && job.attr.length > 0) return job.attr;
	if (typeof job.attrPath === "string" && job.attrPath.length > 0) return job.attrPath;
	if (Array.isArray(job.attrPath) && job.attrPath.length > 0) return job.attrPath.join(".");
	if (hasOutputPath && typeof job.name === "string" && job.name.length > 0) return job.name;
	return "";
}
function convertEvalJob(job, result) {
	const outputPath = typeof job.outputPath === "string" && job.outputPath.length > 0 ? job.outputPath : null;
	const attrPath = resolveAttrPath(job, outputPath !== null);
	if (typeof job.error === "string" && job.error.length > 0) {
		result.errors.push({
			attrPath: attrPath || "<unknown>",
			error: job.error
		});
		return;
	}
	const drvPath = typeof job.drvPath === "string" && job.drvPath.length > 0 ? job.drvPath : outputPath;
	const outputs = job.outputs !== void 0 ? Object.entries(job.outputs).map(([name, outPath]) => ({
		name,
		outPath
	})) : outputPath !== null ? [{
		name: "out",
		outPath: outputPath
	}] : null;
	if (attrPath.length === 0 || !job.system || !drvPath || !job.name || outputs === null) throw new Error(`Invalid nix-eval-jobs entry for "${attrPath || "<unknown>"}"`);
	const isCached = job.isCached ?? job.cacheStatus === "cached";
	result.builds.push({
		attrPath,
		system: job.system,
		drvPath,
		nixName: job.name,
		isCached,
		priority: 100,
		dependsOnDrvPaths: job.constituents ?? [],
		outputs
	});
}
function parseSingleEvalObject(entry, result) {
	const planParsed = safeParse(ingestPlanBuildSchema, entry);
	if (planParsed.success) {
		result.builds.push(planParsed.output);
		return;
	}
	const jobParsed = safeParse(nixEvalJobSchema, entry);
	if (!jobParsed.success) throw new Error(`Invalid evaluation target entry: ${jobParsed.issues[0]?.message ?? "unexpected shape"}`);
	convertEvalJob(jobParsed.output, result);
}
function parseNixEvalJobsOutput(raw) {
	const trimmed = raw.trim();
	const result = {
		builds: [],
		errors: []
	};
	if (trimmed.length === 0) return result;
	if (trimmed.startsWith("[")) {
		const decoded = JSON.parse(trimmed);
		if (!Array.isArray(decoded)) throw new Error("Expected JSON array for evaluation targets");
		for (const entry of decoded) parseSingleEvalObject(entry, result);
		return result;
	}
	for (const line of trimmed.split("\n")) {
		const lineTrimmed = line.trim();
		if (lineTrimmed.length === 0) continue;
		parseSingleEvalObject(JSON.parse(lineTrimmed), result);
	}
	return result;
}
// action/main.ts
const ingestPlanResponseSchema = looseObject({
	evaluationId: pipe(string(), minLength(1)),
	attemptId: optional(string()),
	builds: optional(array(looseObject({
		id: pipe(string(), minLength(1)),
		drvPath: string()
	})))
});
async function defaultFileExists(path) {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}
async function resolveActionMode(params) {
	if (params.mode === "nix" || params.mode === "job") return params.mode;
	if (params.targetsFile) return "nix";
	if (!params.flakeRef.includes(":") && await params.fileExists(join(params.flakeRef, "flake.nix"))) return "nix";
	return "job";
}
const defaultExecCapture = async (command, args) => {
	return new Promise((resolve, reject) => {
		const child = spawn(command, [...args], { stdio: [
			"ignore",
			"pipe",
			"pipe"
		] });
		let stdout = "";
		let stderr = "";
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr?.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("error", reject);
		child.on("close", (code) => {
			resolve({
				exitCode: code,
				stdout,
				stderr
			});
		});
	});
};
async function evaluateWithNixEvalJobs(params) {
	for (const url of params.cacheUrls) if (url.includes(" ") || url.includes("	") || url.includes("\n")) throw new Error(`Invalid cache URL: ${url}`);
	const substituterArgs = params.cacheUrls.length > 0 ? [
		"--option",
		"extra-substituters",
		params.cacheUrls.join(" ")
	] : [];
	const targets = params.attrRoots.length > 0 ? params.attrRoots.map((root) => `${params.flakeRef}#${root}`) : [params.flakeRef];
	const builds = [];
	for (const target of targets) {
		const result = await params.exec("nix-eval-jobs", [
			"--check-cache-status",
			"--constituents",
			"--option",
			"allow-import-from-derivation",
			"false",
			...substituterArgs,
			"--flake",
			target
		]);
		if (result.exitCode !== 0) throw new Error(`nix-eval-jobs failed for ${target} (exit ${result.exitCode ?? "signal"}): ${result.stderr.trim()}`);
		const parsed = parseNixEvalJobsOutput(result.stdout);
		if (parsed.errors.length > 0) {
			const first = parsed.errors[0];
			throw new Error(`Evaluation error in ${first?.attrPath}: ${first?.error}`);
		}
		builds.push(...parsed.builds);
	}
	return builds;
}
async function runActionMain(deps = {}) {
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
	if (!rawServer) throw new Error("Missing required input: server");
	const serverUrl = normalizeHttpUrl(rawServer, "server input");
	const oidcAudience = getActionInput("oidc-audience", env) ?? serverUrl;
	const rawMode = getActionInput("mode", env) ?? "auto";
	const modeParsed = safeParse(actionModeSchema, rawMode);
	if (!modeParsed.success) throw new Error(`Invalid input mode: "${rawMode}" (expected auto, nix, or job)`);
	const targetsFile = getActionInput("targets-file", env);
	const attrRoots = splitListInput(getActionInput("attr-roots", env));
	const cacheUrls = splitListInput(getActionInput("cache-urls", env));
	const buildLogFile = getActionInput("build-log-file", env);
	const flakeRef = getActionInput("flake-ref", env) ?? ".";
	const resolvedMode = await resolveActionMode({
		mode: modeParsed.output,
		targetsFile,
		flakeRef,
		fileExists
	});
	const jobName = resolvedMode === "job" ? getActionInput("job-name", env) ?? env.GITHUB_JOB ?? "default" : void 0;
	const projectSlug = env.GITHUB_REPOSITORY;
	const commitSha = env.GITHUB_SHA;
	if (!projectSlug || !commitSha) throw new Error("GITHUB_REPOSITORY and GITHUB_SHA must be set");
	const jobsetName = inferJobsetName(env);
	const trustTier = await inferTrustTier(env, readFileText);
	const oidcToken = await fetchGitHubOidcToken({
		requestUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL,
		requestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
		audience: oidcAudience,
		fetchImpl
	});
	let builds;
	let syntheticDrvPath;
	if (resolvedMode === "job") {
		const resolvedJobName = jobName ?? "default";
		syntheticDrvPath = `job:gha:${env.GITHUB_RUN_ID ?? "local"}:${env.GITHUB_RUN_ATTEMPT ?? "1"}:${resolvedJobName}`;
		builds = [{
			attrPath: resolvedJobName,
			system: inferRunnerSystem(env),
			drvPath: syntheticDrvPath,
			nixName: resolvedJobName,
			isCached: false,
			priority: 100,
			dependsOnDrvPaths: [],
			outputs: []
		}];
	} else if (targetsFile) {
		const parsed = parseNixEvalJobsOutput(await readFileText(targetsFile));
		if (parsed.errors.length > 0) {
			const first = parsed.errors[0];
			throw new Error(`Evaluation target error in ${first?.attrPath}: ${first?.error}`);
		}
		builds = parsed.builds;
	} else builds = await evaluateWithNixEvalJobs({
		flakeRef,
		attrRoots,
		cacheUrls,
		exec
	});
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
			trustTier,
			binding: {
				platform: "github",
				repoFullName: projectSlug,
				workflowRunId: env.GITHUB_RUN_ID ?? null,
				prNumber,
				externalRef: env.GITHUB_RUN_ATTEMPT ? `attempt:${env.GITHUB_RUN_ATTEMPT}` : null
			},
			builds
		},
		fetchImpl,
		sleep: deps.sleep
	});
	if (!planResponse.ok) throw new Error(await formatHttpErrorMessage("POST /api/v1/ingest/plan failed", planResponse));
	const planPayload = parse(ingestPlanResponseSchema, await planResponse.json());
	const buildId = syntheticDrvPath !== void 0 ? planPayload.builds?.find((entry) => entry.drvPath === syntheticDrvPath)?.id : void 0;
	const stateFile = join(env.RUNNER_TEMP ?? tmpdir(), `unici-state-${crypto.randomUUID()}.json`);
	await writeState(stateFile, {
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
		cacheUrls,
		createdAt: now()
	});
	const envEntries = {
		UNICI_STATE_FILE: stateFile,
		UNICI_EVAL_ID: planPayload.evaluationId,
		UNICI_RESOLVED_MODE: resolvedMode
	};
	if (planPayload.attemptId !== void 0) envEntries.UNICI_ATTEMPT_ID = planPayload.attemptId;
	if (buildId !== void 0) envEntries.UNICI_BUILD_ID = buildId;
	if (env.GITHUB_ENV) await appendEnv(env.GITHUB_ENV, envEntries);
	if (env.GITHUB_OUTPUT) await appendOutput(env.GITHUB_OUTPUT, {
		"evaluation-id": planPayload.evaluationId,
		"build-id": buildId ?? "",
		"resolved-mode": resolvedMode,
		"state-file": stateFile
	});
	log(`unici registered evaluation ${planPayload.evaluationId} in ${resolvedMode} mode (${builds.length} build(s))`);
	return {
		evaluationId: planPayload.evaluationId,
		attemptId: planPayload.attemptId,
		buildId,
		resolvedMode,
		stateFile,
		buildCount: builds.length
	};
}
if (process.argv[1] !== void 0 && import.meta.url === pathToFileURL(process.argv[1]).href) runActionMain().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
export { runActionMain };
