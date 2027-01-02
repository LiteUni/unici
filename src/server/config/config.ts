import * as v from "valibot";

export const defaultJetstreamUrl = "wss://index.tangled.network/subscribe";
export const defaultGitHubOidcIssuer = "https://token.actions.githubusercontent.com";

export const cacheConfigSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  kind: v.optional(v.picklist(["firn", "attic", "nix_http"]), "nix_http"),
  url: v.pipe(v.string(), v.url()),
  publicKey: v.optional(v.string()),
  priority: v.optional(v.number(), 40),
  manualPushTokenEnv: v.optional(v.pipe(v.string(), v.minLength(1))),
  mainRefs: v.optional(v.array(v.pipe(v.string(), v.minLength(1)))),
  mainCache: v.optional(v.pipe(v.string(), v.minLength(1))),
  prStagingCache: v.optional(v.pipe(v.string(), v.minLength(1))),
  allowPrStagingWrite: v.optional(v.boolean()),
  tokenSecretEnv: v.optional(v.pipe(v.string(), v.minLength(1))),
  signingAlgorithm: v.optional(v.picklist(["HS256", "RS256"])),
  tokenTtlSec: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
});
export type CacheConfig = v.InferOutput<typeof cacheConfigSchema>;

export const providerConfigSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  kind: v.picklist(["circleci", "cirrus", "codemagic", "cnb"]),
  enabled: v.optional(v.boolean(), true),
  trustTiers: v.optional(v.array(v.picklist(["trusted_only", "ephemeral_sandboxed"])), [
    "trusted_only",
  ]),
  systems: v.optional(v.array(v.string()), []),
  projects: v.optional(v.array(v.pipe(v.string(), v.minLength(1))), []),
  endpoint: v.optional(v.string()),
  tokenEnv: v.optional(v.string()),
  metadata: v.optional(v.record(v.string(), v.string()), {}),
});
export type ProviderConfig = v.InferOutput<typeof providerConfigSchema>;

export const spindleAdmissionSchema = v.picklist(["open", "allowlist", "closed"]);
export type SpindleAdmission = v.InferOutput<typeof spindleAdmissionSchema>;

export interface DatabaseConfig {
  kind: "d1" | "libsql" | "sqlite";
  url: string | null;
  authToken: string | null;
  sqlitePath: string | null;
}

export interface GitHubAppConfig {
  appId: string;
  privateKeyPem: string;
  installationId: string | null;
}

export interface WebhookConfig {
  githubSecret: string | null;
}

export interface SpindleConfig {
  enabled: boolean;
  hostname: string | null;
  did: string | null;
  privateKeyJwk: string | null;
  admission: SpindleAdmission;
  allowedDids: string[];
  adminDids: string[];
  jetstreamUrl: string;
  plcDirectoryUrl: string;
}

export interface LoadedConfig {
  publicBaseUrl: string;
  database: DatabaseConfig;
  githubApp: GitHubAppConfig | null;
  webhooks: WebhookConfig;
  oidcIssuer: string;
  allowedOwners: string[];
  caches: CacheConfig[];
  providers: ProviderConfig[];
  spindle: SpindleConfig;
  claimSecret: string | null;
}

export interface ServerRuntimeEnv {
  UNICI_PUBLIC_BASE_URL?: string | undefined;
  UNICI_DB_KIND?: string | undefined;
  UNICI_SQLITE_PATH?: string | undefined;
  LIBSQL_URL?: string | undefined;
  LIBSQL_AUTH_TOKEN?: string | undefined;
  UNICI_GITHUB_APP_ID?: string | undefined;
  UNICI_GITHUB_APP_PRIVATE_KEY?: string | undefined;
  UNICI_GITHUB_INSTALLATION_ID?: string | undefined;
  UNICI_GITHUB_WEBHOOK_SECRET?: string | undefined;
  UNICI_OIDC_ISSUER?: string | undefined;
  UNICI_ALLOWED_OWNERS?: string | undefined;
  UNICI_CACHES_JSON?: string | undefined;
  UNICI_PROVIDERS_JSON?: string | undefined;
  UNICI_SPINDLE_ENABLED?: string | undefined;
  UNICI_SPINDLE_HOSTNAME?: string | undefined;
  UNICI_SPINDLE_DID?: string | undefined;
  UNICI_SPINDLE_PRIVATE_KEY_JWK?: string | undefined;
  UNICI_SPINDLE_ADMISSION?: string | undefined;
  UNICI_SPINDLE_ALLOWED_DIDS?: string | undefined;
  UNICI_SPINDLE_ADMIN_DIDS?: string | undefined;
  UNICI_JETSTREAM_URL?: string | undefined;
  UNICI_PLC_DIRECTORY_URL?: string | undefined;
  UNICI_CLAIM_SECRET?: string | undefined;
}

const urlSchema = v.pipe(v.string(), v.url());
const cachesArraySchema = v.array(cacheConfigSchema);
const providersArraySchema = v.array(providerConfigSchema);
const stringArraySchema = v.array(v.pipe(v.string(), v.minLength(1)));

function optionalTrimmed(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseJsonWithSchema<T>(
  raw: string | undefined,
  schema: v.BaseSchema<unknown, T, v.BaseIssue<unknown>>,
  envName: string,
  fallback: T,
): T {
  const trimmed = optionalTrimmed(raw);
  if (trimmed === null) {
    return fallback;
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      `${envName} must be valid JSON: ${error instanceof Error ? error.message : "parse error"}`,
      { cause: error },
    );
  }
  const validated = v.safeParse(schema, parsedJson);
  if (!validated.success) {
    throw new Error(`${envName} failed validation: ${validated.issues[0]?.message ?? "invalid"}`);
  }
  return validated.output;
}

function parseStringList(raw: string | undefined, envName: string): string[] {
  const trimmed = optionalTrimmed(raw);
  if (trimmed === null) {
    return [];
  }
  if (trimmed.startsWith("[")) {
    return parseJsonWithSchema(trimmed, stringArraySchema, envName, []);
  }
  return trimmed
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseAllowedOwners(raw: string | undefined): string[] {
  const trimmed = optionalTrimmed(raw);
  if (trimmed === null) {
    return [];
  }
  const entries = trimmed.startsWith("[")
    ? parseJsonWithSchema(trimmed, stringArraySchema, "UNICI_ALLOWED_OWNERS", [])
    : trimmed.split(",");
  const owners = new Set<string>();
  for (const entry of entries) {
    const normalized = entry.trim().toLowerCase();
    if (
      normalized.length === 0 ||
      normalized === "." ||
      normalized === ".." ||
      normalized.includes("/") ||
      normalized.includes("\\")
    ) {
      throw new Error(`Invalid owner in UNICI_ALLOWED_OWNERS: ${entry}`);
    }
    for (let i = 0; i < normalized.length; i += 1) {
      const code = normalized.charCodeAt(i);
      if (code <= 0x20 || code === 0x7f) {
        throw new Error(`Invalid owner in UNICI_ALLOWED_OWNERS: ${entry}`);
      }
    }
    owners.add(normalized);
  }
  return [...owners];
}

function parseDatabaseConfig(env: ServerRuntimeEnv): DatabaseConfig {
  const libsqlUrl = optionalTrimmed(env.LIBSQL_URL);
  const libsqlAuthToken = optionalTrimmed(env.LIBSQL_AUTH_TOKEN);
  const sqlitePath = optionalTrimmed(env.UNICI_SQLITE_PATH);
  const explicitKind = optionalTrimmed(env.UNICI_DB_KIND);

  if (explicitKind !== null) {
    if (explicitKind !== "d1" && explicitKind !== "libsql" && explicitKind !== "sqlite") {
      throw new Error(`UNICI_DB_KIND must be "d1", "libsql", or "sqlite"`);
    }
    if (explicitKind === "libsql" && libsqlUrl === null) {
      throw new Error("LIBSQL_URL is required when UNICI_DB_KIND=libsql");
    }
    return {
      kind: explicitKind,
      url: libsqlUrl,
      authToken: libsqlAuthToken,
      sqlitePath: sqlitePath ?? ":memory:",
    };
  }
  if (libsqlUrl !== null) {
    return {
      kind: "libsql",
      url: libsqlUrl,
      authToken: libsqlAuthToken,
      sqlitePath: null,
    };
  }
  if (sqlitePath !== null) {
    return {
      kind: "sqlite",
      url: null,
      authToken: null,
      sqlitePath,
    };
  }
  return {
    kind: "d1",
    url: null,
    authToken: null,
    sqlitePath: null,
  };
}

function parseGitHubAppConfig(env: ServerRuntimeEnv): GitHubAppConfig | null {
  const appId = optionalTrimmed(env.UNICI_GITHUB_APP_ID);
  const privateKeyPem = optionalTrimmed(env.UNICI_GITHUB_APP_PRIVATE_KEY);
  if (appId === null && privateKeyPem === null) {
    return null;
  }
  if (appId === null || privateKeyPem === null) {
    throw new Error("UNICI_GITHUB_APP_ID and UNICI_GITHUB_APP_PRIVATE_KEY must both be set");
  }
  return {
    appId,
    privateKeyPem: privateKeyPem.replaceAll("\\n", "\n"),
    installationId: optionalTrimmed(env.UNICI_GITHUB_INSTALLATION_ID),
  };
}

function parseBooleanFlag(raw: string | undefined, defaultValue: boolean): boolean {
  const trimmed = optionalTrimmed(raw);
  if (trimmed === null) {
    return defaultValue;
  }
  const lower = trimmed.toLowerCase();
  if (lower === "true" || lower === "1" || lower === "yes") {
    return true;
  }
  if (lower === "false" || lower === "0" || lower === "no") {
    return false;
  }
  throw new Error(`Invalid boolean value "${trimmed}"`);
}

function normalizeUrl(raw: string, envName: string): string {
  const validated = v.safeParse(urlSchema, raw);
  if (!validated.success) {
    throw new Error(`${envName} must be a valid URL`);
  }
  return raw.endsWith("/") ? raw.slice(0, -1) : raw;
}

export function loadServerConfig(env: ServerRuntimeEnv): LoadedConfig {
  const rawBaseUrl = optionalTrimmed(env.UNICI_PUBLIC_BASE_URL) ?? "http://localhost:8787";
  const publicBaseUrl = normalizeUrl(rawBaseUrl, "UNICI_PUBLIC_BASE_URL");
  const oidcIssuer = normalizeUrl(
    optionalTrimmed(env.UNICI_OIDC_ISSUER) ?? defaultGitHubOidcIssuer,
    "UNICI_OIDC_ISSUER",
  );
  const spindleHostname = optionalTrimmed(env.UNICI_SPINDLE_HOSTNAME);
  const spindleDid =
    optionalTrimmed(env.UNICI_SPINDLE_DID) ??
    (spindleHostname !== null ? `did:web:${spindleHostname}` : null);
  const admissionRaw = optionalTrimmed(env.UNICI_SPINDLE_ADMISSION) ?? "allowlist";
  const admissionParsed = v.safeParse(spindleAdmissionSchema, admissionRaw);
  if (!admissionParsed.success) {
    throw new Error(`UNICI_SPINDLE_ADMISSION must be "open", "allowlist", or "closed"`);
  }

  return {
    publicBaseUrl,
    database: parseDatabaseConfig(env),
    githubApp: parseGitHubAppConfig(env),
    webhooks: {
      githubSecret: optionalTrimmed(env.UNICI_GITHUB_WEBHOOK_SECRET),
    },
    oidcIssuer,
    allowedOwners: parseAllowedOwners(env.UNICI_ALLOWED_OWNERS),
    caches: parseJsonWithSchema(env.UNICI_CACHES_JSON, cachesArraySchema, "UNICI_CACHES_JSON", []),
    providers: parseJsonWithSchema(
      env.UNICI_PROVIDERS_JSON,
      providersArraySchema,
      "UNICI_PROVIDERS_JSON",
      [],
    ),
    spindle: {
      enabled: parseBooleanFlag(env.UNICI_SPINDLE_ENABLED, false),
      hostname: spindleHostname,
      did: spindleDid,
      privateKeyJwk: optionalTrimmed(env.UNICI_SPINDLE_PRIVATE_KEY_JWK),
      admission: admissionParsed.output,
      allowedDids: parseStringList(env.UNICI_SPINDLE_ALLOWED_DIDS, "UNICI_SPINDLE_ALLOWED_DIDS"),
      adminDids: parseStringList(env.UNICI_SPINDLE_ADMIN_DIDS, "UNICI_SPINDLE_ADMIN_DIDS"),
      jetstreamUrl: optionalTrimmed(env.UNICI_JETSTREAM_URL) ?? defaultJetstreamUrl,
      plcDirectoryUrl: normalizeUrl(
        optionalTrimmed(env.UNICI_PLC_DIRECTORY_URL) ?? "https://plc.directory",
        "UNICI_PLC_DIRECTORY_URL",
      ),
    },
    claimSecret: optionalTrimmed(env.UNICI_CLAIM_SECRET),
  };
}
