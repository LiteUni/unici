import { pathToFileURL } from "node:url";
import {
  appendGithubKeyValues,
  getActionInput,
  normalizeJobStatus,
  readActionState,
  writeActionState,
  type ActionJobStatus,
  type ActionState,
} from "./common.ts";

export interface ActionStatusDeps {
  env?: Readonly<Record<string, string | undefined>>;
  readState?: (path: string) => Promise<ActionState>;
  writeState?: (path: string, state: ActionState) => Promise<void>;
  appendEnv?: (filePath: string, entries: Readonly<Record<string, string>>) => Promise<void>;
  log?: (message: string) => void;
}

export interface ActionStatusResult {
  status: ActionJobStatus;
  stateFile: string | undefined;
  stateUpdated: boolean;
}

export async function runActionStatus(deps: ActionStatusDeps = {}): Promise<ActionStatusResult> {
  const env = deps.env ?? process.env;
  const readState = deps.readState ?? readActionState;
  const writeState = deps.writeState ?? writeActionState;
  const appendEnv = deps.appendEnv ?? appendGithubKeyValues;
  const log = deps.log ?? ((message) => console.log(message));

  const rawStatus = getActionInput("status", env);
  const status = normalizeJobStatus(rawStatus);
  if (!status) {
    throw new Error(
      `Invalid or missing status input: "${rawStatus ?? ""}" (expected success, failure, or cancelled)`,
    );
  }

  const stateFile = getActionInput("state-file", env) ?? env.UNICI_STATE_FILE;
  let stateUpdated = false;
  if (stateFile) {
    try {
      const state = await readState(stateFile);
      await writeState(stateFile, { ...state, finalStatus: status });
      stateUpdated = true;
    } catch {
      log(`::warning::unici status: unable to update state file ${stateFile}`);
    }
  }

  if (env.GITHUB_ENV) {
    await appendEnv(env.GITHUB_ENV, { UNICI_JOB_STATUS: status });
  }

  log(`unici recorded final job status: ${status}`);
  return { status, stateFile, stateUpdated };
}

const isEntryPoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  runActionStatus().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
