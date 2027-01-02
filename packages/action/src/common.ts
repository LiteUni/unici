import { appendFile, readFile, rename, writeFile } from "node:fs/promises";
import * as v from "valibot";
import { normalizeHttpUrl, trustTierSchema, type TrustTier } from "@unici/shared";

export const actionModeSchema = v.picklist(["auto", "nix", "job"]);
export type ActionMode = v.InferOutput<typeof actionModeSchema>;

export const resolvedActionModeSchema = v.picklist(["nix", "job"]);
export type ResolvedActionMode = v.InferOutput<typeof resolvedActionModeSchema>;

export const actionJobStatusSchema = v.picklist(["succeeded", "failed", "cancelled"]);
export type ActionJobStatus = v.InferOutput<typeof actionJobStatusSchema>;

export const actionStateSchema = v.object({
  serverUrl: v.pipe(v.string(), v.minLength(1)),
  oidcAudience: v.pipe(v.string(), v.minLength(1)),
  evaluationId: v.pipe(v.string(), v.minLength(1)),
  attemptId: v.optional(v.string()),
  buildId: v.optional(v.string()),
  mode: v.optional(resolvedActionModeSchema),
  jobName: v.optional(v.string()),
  finalStatus: v.optional(actionJobStatusSchema),
  projectSlug: v.pipe(v.string(), v.minLength(1)),
  jobsetName: v.pipe(v.string(), v.minLength(1)),
  commitSha: v.pipe(v.string(), v.minLength(1)),
  buildLogFile: v.optional(v.string()),
  targetsFile: v.optional(v.string()),
  builtOutputsFile: v.optional(v.string()),
  finalize: v.optional(v.boolean()),
  skipStatusDrvPaths: v.optional(v.array(v.string())),
  targetDerivations: v.optional(
    v.array(
      v.object({
        drvPath: v.string(),
        attrPath: v.string(),
        outPaths: v.array(v.string()),
      }),
    ),
  ),
  cacheUrls: v.array(v.string()),
  createdAt: v.number(),
});

export type ActionState = v.InferOutput<typeof actionStateSchema>;

const oidcResponseSchema = v.object({
  value: v.pipe(v.string(), v.minLength(1)),
});

export function getActionInput(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const key = `INPUT_${name.replaceAll(" ", "_").toUpperCase()}`;
  const raw = env[key];
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parseBooleanInput(
  raw: string | undefined,
  defaultValue: boolean,
  name: string,
): boolean {
  if (raw === undefined) {
    return defaultValue;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  throw new Error(`Invalid boolean input ${name}: "${raw}" (expected true or false)`);
}

export function splitListInput(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .replaceAll("\r\n", "\n")
    .replaceAll(",", "\n")
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export async function appendGithubKeyValues(
  filePath: string,
  entries: Readonly<Record<string, string>>,
): Promise<void> {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(entries)) {
    const delimiter = `UNICI_EOF_${crypto.randomUUID()}`;
    lines.push(`${key}<<${delimiter}\n${value}\n${delimiter}\n`);
  }
  if (lines.length > 0) {
    await appendFile(filePath, lines.join(""), "utf8");
  }
}

export async function writeActionState(path: string, state: ActionState): Promise<void> {
  const tempPath = `${path}.tmp-${crypto.randomUUID()}`;
  await writeFile(tempPath, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
  await rename(tempPath, path);
}

export async function readActionState(path: string): Promise<ActionState> {
  const raw = await readFile(path, "utf8");
  const decoded: unknown = JSON.parse(raw);
  return v.parse(actionStateSchema, decoded);
}

export function normalizeJobStatus(raw: string | undefined): ActionJobStatus | undefined {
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
  return undefined;
}

export function inferRunnerSystem(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const os = env.RUNNER_OS?.trim().toLowerCase();
  const arch = env.RUNNER_ARCH?.trim().toLowerCase();
  if (os === "linux" && arch === "x64") {
    return "x86_64-linux";
  }
  if (os === "linux" && arch === "arm64") {
    return "aarch64-linux";
  }
  if (os === "macos" && arch === "arm64") {
    return "aarch64-darwin";
  }
  if (os === "macos" && arch === "x64") {
    return "x86_64-darwin";
  }
  return "unknown";
}

export async function fetchGitHubOidcToken(params: {
  requestUrl: string | undefined;
  requestToken: string | undefined;
  audience: string;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  if (!params.requestUrl || !params.requestToken) {
    throw new Error(
      "Missing GitHub Actions OIDC environment (ACTIONS_ID_TOKEN_REQUEST_URL / ACTIONS_ID_TOKEN_REQUEST_TOKEN); ensure permissions include id-token: write",
    );
  }
  const base = normalizeHttpUrl(params.requestUrl, "ACTIONS_ID_TOKEN_REQUEST_URL");
  const url = new URL(base);
  url.searchParams.set("audience", params.audience);
  const fetchImpl = params.fetchImpl ?? fetch;
  const response = await fetchImpl(url, {
    redirect: "manual",
    headers: {
      authorization: `Bearer ${params.requestToken}`,
      accept: "application/json",
    },
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch GitHub Actions OIDC token: HTTP ${response.status}`);
  }
  const parsed = v.parse(oidcResponseSchema, await response.json());
  return parsed.value;
}

export function inferPrNumber(githubRef: string | undefined): number | null {
  if (!githubRef || !githubRef.startsWith("refs/pull/")) {
    return null;
  }
  const rest = githubRef.slice("refs/pull/".length);
  const slashIndex = rest.indexOf("/");
  const rawNumber = slashIndex >= 0 ? rest.slice(0, slashIndex) : rest;
  if (rawNumber.length === 0) {
    return null;
  }
  const parsed = Number(rawNumber);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function inferJobsetName(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const prNumber = inferPrNumber(env.GITHUB_REF);
  if (prNumber !== null) {
    return `pr-${prNumber}`;
  }
  if (env.GITHUB_REF_NAME && env.GITHUB_REF_NAME.length > 0) {
    return env.GITHUB_REF_NAME;
  }
  const ref = env.GITHUB_REF ?? "";
  if (ref.startsWith("refs/heads/")) {
    return ref.slice("refs/heads/".length);
  }
  if (ref.startsWith("refs/tags/")) {
    return ref.slice("refs/tags/".length);
  }
  return "default";
}

const eventPayloadSchema = v.looseObject({
  pull_request: v.optional(
    v.looseObject({
      head: v.optional(
        v.looseObject({
          repo: v.optional(
            v.nullable(
              v.looseObject({
                full_name: v.optional(v.string()),
              }),
            ),
          ),
        }),
      ),
    }),
  ),
});

export async function inferTrustTier(
  env: Readonly<Record<string, string | undefined>> = process.env,
  readFileText: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): Promise<TrustTier> {
  const explicit = env.UNICI_TRUST_TIER;
  if (explicit !== undefined) {
    return v.parse(trustTierSchema, explicit);
  }
  if (env.GITHUB_EVENT_NAME !== "pull_request" && env.GITHUB_EVENT_NAME !== "pull_request_target") {
    return "trusted_only";
  }
  const eventPath = env.GITHUB_EVENT_PATH;
  const repoFullName = env.GITHUB_REPOSITORY;
  if (!eventPath || !repoFullName) {
    return "ephemeral_sandboxed";
  }
  try {
    const raw = await readFileText(eventPath);
    const parsed = v.safeParse(eventPayloadSchema, JSON.parse(raw));
    if (!parsed.success) {
      return "ephemeral_sandboxed";
    }
    const headRepo = parsed.output.pull_request?.head?.repo?.full_name;
    return headRepo === repoFullName ? "trusted_only" : "ephemeral_sandboxed";
  } catch {
    return "ephemeral_sandboxed";
  }
}
