import { pathToFileURL } from "node:url";
import { appendGithubKeyValues, getActionInput, normalizeJobStatus, readActionState, writeActionState } from "./common-faf66b23.mjs";
// packages/action/src/status.ts
async function runActionStatus(deps = {}) {
	const env = deps.env ?? process.env;
	const readState = deps.readState ?? readActionState;
	const writeState = deps.writeState ?? writeActionState;
	const appendEnv = deps.appendEnv ?? appendGithubKeyValues;
	const log = deps.log ?? ((message) => console.log(message));
	const rawStatus = getActionInput("status", env);
	const status = normalizeJobStatus(rawStatus);
	if (!status) throw new Error(`Invalid or missing status input: "${rawStatus ?? ""}" (expected success, failure, or cancelled)`);
	const stateFile = getActionInput("state-file", env) ?? env.UNICI_STATE_FILE;
	let stateUpdated = false;
	if (stateFile) try {
		await writeState(stateFile, {
			...await readState(stateFile),
			finalStatus: status
		});
		stateUpdated = true;
	} catch {
		log(`::warning::unici status: unable to update state file ${stateFile}`);
	}
	if (env.GITHUB_ENV) await appendEnv(env.GITHUB_ENV, { UNICI_JOB_STATUS: status });
	log(`unici recorded final job status: ${status}`);
	return {
		status,
		stateFile,
		stateUpdated
	};
}
if (process.argv[1] !== void 0 && import.meta.url === pathToFileURL(process.argv[1]).href) runActionStatus().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
export { runActionStatus };
