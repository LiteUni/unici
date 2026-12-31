import { createReadStream } from "node:fs";
import { access } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { BatchLogReporter, classifyNixFailure, fetchGitHubOidcToken, formatHttpErrorMessage, getActionInput, maxLogChunkBytes, normalizeJobStatus, postJsonWithRetry, readActionState } from "./common-106c946b.mjs";
// action/post.ts
const missingStatusMessage = "Job status not reported (add LiteUni/unici/status with if: always() or set UNICI_JOB_STATUS)";
const statusSeverity = {
	succeeded: 0,
	cancelled: 1,
	failed: 2
};
function resolveFinalStatus(params) {
	const normalizedEnv = normalizeJobStatus(params.envStatus);
	if (params.stateStatus !== void 0 && normalizedEnv !== void 0) return {
		status: statusSeverity[normalizedEnv] > statusSeverity[params.stateStatus] ? normalizedEnv : params.stateStatus,
		missingStatus: false
	};
	if (params.stateStatus !== void 0) return {
		status: params.stateStatus,
		missingStatus: false
	};
	if (normalizedEnv !== void 0) return {
		status: normalizedEnv,
		missingStatus: false
	};
	if (params.inputStatus !== void 0) {
		params.log("::warning::job-status input on main is evaluated before later steps run; prefer LiteUni/unici/status with if: always() or set UNICI_JOB_STATUS");
		const normalizedInput = normalizeJobStatus(params.inputStatus);
		if (normalizedInput !== void 0) return {
			status: normalizedInput,
			missingStatus: false
		};
	}
	if (params.failureKind !== null) return {
		status: "failed",
		missingStatus: false
	};
	params.log(`::warning::${missingStatusMessage}`);
	return {
		status: "failed",
		missingStatus: true
	};
}
function isFileNotFoundError(error) {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
async function defaultOpenLogStream(path) {
	try {
		await access(path);
		return createReadStream(path);
	} catch {
		return null;
	}
}
async function runActionPost(deps = {}) {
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
	let state;
	try {
		state = await readState(stateFile);
	} catch (error) {
		if (isFileNotFoundError(error)) {
			log(`unici post: state file ${stateFile} not found, skipping completion report`);
			return { skipped: true };
		}
		throw new Error(`unici post: failed to parse state file ${stateFile}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
	const oidcToken = await fetchGitHubOidcToken({
		requestUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL,
		requestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
		audience: state.oidcAudience,
		fetchImpl
	});
	let tailText = "";
	let deferredError = null;
	if (state.buildLogFile) try {
		const stream = deps.openLogStream ? deps.openLogStream(state.buildLogFile) : await defaultOpenLogStream(state.buildLogFile);
		if (stream !== null) {
			const reporter = new BatchLogReporter({
				target: {
					kind: "ingest",
					serverUrl: state.serverUrl,
					evaluationId: state.evaluationId,
					token: oidcToken,
					buildId: state.buildId,
					attemptId: state.attemptId
				},
				maxChunkBytes: maxLogChunkBytes,
				fetchImpl,
				sleep: deps.sleep,
				now
			});
			const decoder = new TextDecoder();
			try {
				for await (const chunk of stream) {
					const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
					reporter.pushText(text, "stdout");
					await reporter.flushIfReady();
				}
				const trailing = decoder.decode();
				if (trailing.length > 0) reporter.pushText(trailing, "stdout");
			} finally {
				await reporter.close();
			}
			tailText = reporter.getTailText();
		}
	} catch (error) {
		deferredError = error;
	}
	const failureKind = classifyNixFailure(tailText);
	const { status, missingStatus } = resolveFinalStatus({
		stateStatus: state.finalStatus,
		envStatus: env.UNICI_JOB_STATUS,
		inputStatus: getActionInput("job-status", env),
		failureKind,
		log
	});
	const evalError = status === "succeeded" ? null : missingStatus ? missingStatusMessage : failureKind !== null ? `Job ${status} (${failureKind})` : `Job ${status}`;
	const isJobMode = state.mode === "job" && state.buildId !== void 0;
	let event = null;
	if (isJobMode) {
		const buildStatus = status === "succeeded" ? "succeeded" : status === "cancelled" ? "cancelled" : "failed_build";
		event = {
			buildId: state.buildId,
			status: buildStatus,
			stream: "system",
			timestamp: now()
		};
		if (status !== "succeeded") {
			event.failureMessage = evalError;
			if (failureKind !== null) event.failureKind = failureKind;
		}
	} else if (status !== "succeeded" && failureKind !== null) {
		event = {
			stream: "system",
			failureKind,
			failureMessage: evalError,
			timestamp: now()
		};
		if (state.attemptId !== void 0) event.attemptId = state.attemptId;
	}
	if (event !== null) try {
		const eventResponse = await postJsonWithRetry({
			url: `${state.serverUrl}/api/v1/ingest/events`,
			bearerToken: oidcToken,
			body: {
				evaluationId: state.evaluationId,
				events: [event]
			},
			fetchImpl,
			sleep: deps.sleep
		});
		if (!eventResponse.ok) throw new Error(await formatHttpErrorMessage("POST /api/v1/ingest/events failed", eventResponse));
	} catch (error) {
		if (deferredError === null) deferredError = error;
	}
	const completeResponse = await postJsonWithRetry({
		url: `${state.serverUrl}/api/v1/ingest/complete`,
		bearerToken: oidcToken,
		body: {
			evaluationId: state.evaluationId,
			...isJobMode ? { buildId: state.buildId } : {},
			status,
			evalError,
			...failureKind !== null ? { failureKind } : {},
			finishedAt: now()
		},
		fetchImpl,
		sleep: deps.sleep
	});
	if (!completeResponse.ok) throw new Error(await formatHttpErrorMessage("POST /api/v1/ingest/complete failed", completeResponse));
	if (deferredError !== null) throw deferredError;
	log(`unici finalized evaluation ${state.evaluationId} as ${status}`);
	return {
		skipped: false,
		evaluationId: state.evaluationId,
		status,
		failureKind
	};
}
if (process.argv[1] !== void 0 && import.meta.url === pathToFileURL(process.argv[1]).href) runActionPost().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
export { runActionPost };
