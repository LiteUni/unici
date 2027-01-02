import * as v from "valibot";
import type { SqlDatabase } from "../../db/database.ts";
import {
  addEvalBinding,
  findOrCreateEvaluation,
  getCursor,
  getProjectByRepoDid,
  getProjectBySlug,
  listEvalBindings,
  setCursor,
  upsertJobset,
} from "../../db/repository.ts";
import { isDisallowedExternalHost } from "../../http/url.ts";
import { buildTangledProjectSlug, parseRepoParam, parseSlugToRepo } from "./mapping.ts";

export const defaultJetstreamCursorName = "jetstream_time_us";
export const defaultJetstreamCollections: readonly string[] = [
  "org.tangled.repo.pull",
  "org.tangled.repo.pull.patch",
  "org.tangled.track.ticket",
  "org.tangled.review.patch",
];

const pullRequestCollections = new Set(defaultJetstreamCollections);

const tangledPullRecordSchema = v.looseObject({
  target: v.optional(
    v.looseObject({
      repo: v.optional(v.string()),
      branch: v.optional(v.string()),
    }),
  ),
  targetBranch: v.optional(v.string()),
  source: v.optional(
    v.looseObject({
      sha: v.optional(v.string()),
      repo: v.optional(v.string()),
      branch: v.optional(v.string()),
    }),
  ),
  repo: v.optional(
    v.union([
      v.string(),
      v.looseObject({
        did: v.optional(v.string()),
        name: v.optional(v.string()),
      }),
    ]),
  ),
  repoName: v.optional(v.string()),
  head: v.optional(v.string()),
  rev: v.optional(v.string()),
  commit: v.optional(v.string()),
  ticket: v.optional(v.string()),
  pull: v.optional(v.string()),
});

type TangledPullRecord = v.InferOutput<typeof tangledPullRecordSchema>;

interface TargetProjectMatch {
  id: string;
  slug: string;
  defaultBranch: string;
  knotDid: string | null;
  repoDid: string | null;
}

function nonEmpty(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseAtUri(raw: string): { did: string; rkey: string } | null {
  if (!raw.startsWith("at://")) {
    return null;
  }
  const parts = raw.slice("at://".length).split("/");
  if (parts.length !== 3) {
    return null;
  }
  const [did, collection, rkey] = parts;
  if (!did || !did.startsWith("did:") || !collection || !rkey) {
    return null;
  }
  return { did, rkey };
}

function extractRepoRef(
  eventDid: string,
  record: TangledPullRecord,
): { did: string; name: string | null } | null {
  const repoNameHint = nonEmpty(record.repoName);
  const targetRepo = nonEmpty(record.target?.repo);
  const repoString = targetRepo ?? (typeof record.repo === "string" ? nonEmpty(record.repo) : null);
  if (repoString !== null) {
    if (repoString.startsWith("at://")) {
      const parsedUri = parseAtUri(repoString);
      return parsedUri ? { did: parsedUri.did, name: repoNameHint } : null;
    }
    const parsedSlug = parseRepoParam(repoString);
    if (parsedSlug) {
      return { did: parsedSlug.did, name: parsedSlug.name };
    }
    if (repoString.startsWith("did:") && !repoString.includes("/")) {
      return { did: repoString, name: repoNameHint };
    }
    return null;
  }
  if (typeof record.repo === "object" && record.repo !== null) {
    const did = nonEmpty(record.repo.did) ?? eventDid;
    if (!did.startsWith("did:")) {
      return null;
    }
    return { did, name: nonEmpty(record.repo.name) ?? repoNameHint };
  }
  return eventDid.startsWith("did:") ? { did: eventDid, name: repoNameHint } : null;
}

function resolvePullRkey(record: TangledPullRecord, fallbackRkey: string): string {
  const parentRef = nonEmpty(record.ticket) ?? nonEmpty(record.pull);
  if (parentRef === null) {
    return fallbackRkey;
  }
  if (parentRef.startsWith("at://")) {
    return parseAtUri(parentRef)?.rkey ?? fallbackRkey;
  }
  return parentRef.includes("/") ? fallbackRkey : parentRef;
}

async function findEnabledTangledProject(
  db: SqlDatabase,
  repoRef: { did: string; name: string | null },
): Promise<TargetProjectMatch | null> {
  const byRepoDid = await getProjectByRepoDid(db, repoRef.did);
  if (byRepoDid && byRepoDid.enabled) {
    return {
      id: byRepoDid.id,
      slug: byRepoDid.slug,
      defaultBranch: byRepoDid.defaultBranch,
      knotDid: byRepoDid.knotDid ?? null,
      repoDid: byRepoDid.repoDid ?? repoRef.did,
    };
  }
  if (repoRef.name !== null) {
    const project = await getProjectBySlug(db, buildTangledProjectSlug(repoRef.did, repoRef.name));
    if (!project || !project.enabled || project.forge !== "tangled") {
      return null;
    }
    return {
      id: project.id,
      slug: project.slug,
      defaultBranch: project.defaultBranch,
      knotDid: project.knotDid ?? null,
      repoDid: project.repoDid ?? null,
    };
  }
  const prefix = `${repoRef.did}/`;
  // Match with substr rather than LIKE so DID characters are never interpreted as wildcards
  const matches = await db.all<{
    id: string;
    slug: string;
    default_branch: string;
    knot_did: string | null;
    repo_did: string | null;
  }>(
    `SELECT id, slug, default_branch, knot_did, repo_did FROM projects
     WHERE forge = 'tangled' AND enabled = 1 AND (slug = ? OR substr(slug, 1, ?) = ?)
     LIMIT 2`,
    [repoRef.did, prefix.length, prefix],
  );
  if (matches.length !== 1) {
    return null;
  }
  const match = matches[0]!;
  return {
    id: match.id,
    slug: match.slug,
    defaultBranch: match.default_branch,
    knotDid: match.knot_did,
    repoDid: match.repo_did,
  };
}

function extractCommitSha(record: TangledPullRecord): string | null {
  return (
    nonEmpty(record.source?.sha) ??
    nonEmpty(record.head) ??
    nonEmpty(record.rev) ??
    nonEmpty(record.commit)
  );
}

function extractTargetBranch(record: TangledPullRecord): string | null {
  return nonEmpty(record.targetBranch) ?? nonEmpty(record.target?.branch);
}

function parsePullRecord(raw: unknown): TangledPullRecord | null {
  const parsed = v.safeParse(tangledPullRecordSchema, raw);
  return parsed.success ? parsed.output : null;
}

export function createSpindleJetstreamEventHandler(params: {
  db: SqlDatabase;
}): JetstreamBurstOptions["onEvent"] {
  return async (event, context) => {
    if (event.kind !== "commit") {
      return;
    }
    if (event.commit.operation !== "create" && event.commit.operation !== "update") {
      return;
    }
    if (!pullRequestCollections.has(event.commit.collection)) {
      return;
    }

    let record: TangledPullRecord | null = null;
    let verifiedViaKnot = false;
    if (event.commit.record !== undefined) {
      record = parsePullRecord(event.commit.record);
      if (!record) {
        return;
      }
    } else if (context.fetchKnotRecord) {
      const fetched = await context.fetchKnotRecord({
        did: event.did,
        collection: event.commit.collection,
        rkey: event.commit.rkey,
      });
      if (!fetched) {
        return;
      }
      verifiedViaKnot = true;
      record = parsePullRecord(fetched);
      if (!record) {
        return;
      }
    } else {
      return;
    }

    let targetBranch = extractTargetBranch(record);
    // Plain issues share org.tangled.track.ticket and omit targetBranch
    if (event.commit.collection === "org.tangled.track.ticket" && targetBranch === null) {
      return;
    }

    let commitSha = extractCommitSha(record);
    if (commitSha === null && event.commit.record !== undefined && context.fetchKnotRecord) {
      const fetched = await context.fetchKnotRecord({
        did: event.did,
        collection: event.commit.collection,
        rkey: event.commit.rkey,
      });
      if (fetched) {
        verifiedViaKnot = true;
        const parsedFetched = parsePullRecord(fetched);
        if (parsedFetched) {
          record = parsedFetched;
          targetBranch = extractTargetBranch(record);
          if (event.commit.collection === "org.tangled.track.ticket" && targetBranch === null) {
            return;
          }
          commitSha = extractCommitSha(record);
        }
      }
    }
    if (commitSha === null) {
      return;
    }

    const repoRef = extractRepoRef(event.did, record);
    if (!repoRef) {
      return;
    }
    const project = await findEnabledTangledProject(params.db, repoRef);
    if (!project) {
      return;
    }

    let targetProject = project;
    let effectiveRecord = record;
    let effectiveTargetBranch = targetBranch;
    let effectiveCommitSha = commitSha;
    const parsedSlug = parseSlugToRepo(project.slug);
    const isTrustedIssuer =
      (project.repoDid !== null && event.did === project.repoDid) ||
      event.did === parsedSlug.did ||
      (project.knotDid !== null && event.did === project.knotDid);
    if (!isTrustedIssuer && !verifiedViaKnot) {
      // Third-party ATProto records must be confirmed via knot lookup and use the authoritative record returned
      if (!context.fetchKnotRecord) {
        return;
      }
      const verified = await context.fetchKnotRecord({
        did: event.did,
        collection: event.commit.collection,
        rkey: event.commit.rkey,
      });
      if (!verified) {
        return;
      }
      const parsedVerified = parsePullRecord(verified);
      if (!parsedVerified) {
        return;
      }
      effectiveRecord = parsedVerified;
      effectiveTargetBranch = extractTargetBranch(effectiveRecord);
      if (
        event.commit.collection === "org.tangled.track.ticket" &&
        effectiveTargetBranch === null
      ) {
        return;
      }
      const verifiedCommitSha = extractCommitSha(effectiveRecord);
      if (verifiedCommitSha === null) {
        return;
      }
      effectiveCommitSha = verifiedCommitSha;
      const verifiedRepoRef = extractRepoRef(event.did, effectiveRecord);
      if (!verifiedRepoRef) {
        return;
      }
      const reResolvedProject = await findEnabledTangledProject(params.db, verifiedRepoRef);
      if (!reResolvedProject) {
        return;
      }
      targetProject = reResolvedProject;
    }

    const pullRkey = resolvePullRkey(effectiveRecord, event.commit.rkey);
    const jobset = await upsertJobset(params.db, {
      projectId: targetProject.id,
      name: `pull-${pullRkey}`,
      branch: effectiveTargetBranch ?? targetProject.defaultBranch,
    });
    const { evaluation, created } = await findOrCreateEvaluation(params.db, {
      projectId: targetProject.id,
      jobsetId: jobset.id,
      commitSha: effectiveCommitSha,
      gitRef: effectiveTargetBranch,
      trustTier: "ephemeral_sandboxed",
    });
    const targetSlug = parseSlugToRepo(targetProject.slug);
    const externalRef = `jetstream:${event.commit.collection}:${event.commit.rkey}`;
    const alreadyBound =
      !created &&
      (await listEvalBindings(params.db, evaluation.id)).some(
        (binding) =>
          binding.platform === "tangled" &&
          binding.pullRkey === pullRkey &&
          binding.externalRef === externalRef,
      );
    if (!alreadyBound) {
      await addEvalBinding(params.db, {
        evaluationId: evaluation.id,
        platform: "tangled",
        repoDid: targetProject.repoDid ?? targetSlug.did,
        repoName: targetSlug.name,
        pipelineId: evaluation.id,
        pullRkey,
        externalRef,
      });
    }
  };
}

const jetstreamCommitSchema = v.object({
  rev: v.string(),
  operation: v.picklist(["create", "update", "delete"]),
  collection: v.pipe(v.string(), v.minLength(1)),
  rkey: v.pipe(v.string(), v.minLength(1)),
  record: v.optional(v.record(v.string(), v.unknown())),
  cid: v.optional(v.string()),
});

export const jetstreamEventSchema = v.variant("kind", [
  v.object({
    did: v.pipe(v.string(), v.minLength(1)),
    time_us: v.pipe(v.number(), v.integer(), v.minValue(0)),
    kind: v.literal("commit"),
    commit: jetstreamCommitSchema,
  }),
  v.object({
    did: v.pipe(v.string(), v.minLength(1)),
    time_us: v.pipe(v.number(), v.integer(), v.minValue(0)),
    kind: v.literal("identity"),
    identity: v.looseObject({
      did: v.string(),
    }),
  }),
  v.object({
    did: v.pipe(v.string(), v.minLength(1)),
    time_us: v.pipe(v.number(), v.integer(), v.minValue(0)),
    kind: v.literal("account"),
    account: v.looseObject({
      active: v.boolean(),
      did: v.string(),
    }),
  }),
]);

export type JetstreamEvent = v.InferOutput<typeof jetstreamEventSchema>;

export interface JetstreamSocketLike {
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  close(code?: number, reason?: string): void;
}

export type JetstreamSocketFactory = (url: string) => JetstreamSocketLike;

export type KnotRecordFetcher = (params: {
  did: string;
  collection: string;
  rkey: string;
}) => Promise<Record<string, unknown> | null>;

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function validateJetstreamEndpoint(endpoint: string): URL {
  const url = new URL(endpoint);
  if (url.username || url.password) {
    throw new Error("Jetstream endpoint must not include credentials");
  }
  if (url.protocol === "wss:") {
    if (isDisallowedExternalHost(url.hostname)) {
      throw new Error("Jetstream endpoint host is not allowed");
    }
    return url;
  }
  if (url.protocol === "ws:" && isLoopbackHost(url.hostname)) {
    return url;
  }
  throw new Error("Jetstream endpoint must use wss:// (or ws:// only for localhost)");
}

export function buildJetstreamSubscribeUrl(params: {
  endpoint: string;
  cursor?: string | null;
  wantedCollections?: readonly string[];
}): string {
  const url = validateJetstreamEndpoint(params.endpoint);
  if (params.cursor !== undefined && params.cursor !== null && params.cursor.length > 0) {
    url.searchParams.set("cursor", params.cursor);
  }
  const collections = params.wantedCollections ?? defaultJetstreamCollections;
  for (const collection of collections) {
    url.searchParams.append("wantedCollections", collection);
  }
  return url.toString();
}

const utf8Decoder = new TextDecoder();

function decodeMessageData(data: unknown): string | null {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    return utf8Decoder.decode(data);
  }
  return null;
}

function parseJetstreamEvent(rawData: unknown): JetstreamEvent | null {
  const text = decodeMessageData(rawData);
  if (text === null) {
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = v.safeParse(jetstreamEventSchema, json);
  return parsed.success ? parsed.output : null;
}

export interface JetstreamBurstOptions {
  db: SqlDatabase;
  endpoint: string;
  cursorName?: string;
  wantedCollections?: readonly string[];
  maxDurationMs?: number;
  maxMessages?: number;
  onEvent: (
    event: JetstreamEvent,
    context: { fetchKnotRecord?: KnotRecordFetcher },
  ) => Promise<void>;
  fetchKnotRecord?: KnotRecordFetcher;
  socketFactory?: JetstreamSocketFactory;
  signal?: AbortSignal;
  onError?: (error: unknown) => void;
}

export type JetstreamStopReason = "max_duration" | "max_messages" | "aborted" | "closed" | "error";

export interface JetstreamBurstResult {
  processed: number;
  skippedInvalid: number;
  lastCursor: string | null;
  stopReason: JetstreamStopReason;
}

function defaultSocketFactory(url: string): JetstreamSocketLike {
  return new WebSocket(url) as unknown as JetstreamSocketLike;
}

export async function drainJetstreamBurst(
  options: JetstreamBurstOptions,
): Promise<JetstreamBurstResult> {
  const cursorName = options.cursorName ?? defaultJetstreamCursorName;
  const maxDurationMs = options.maxDurationMs ?? 250;
  const maxMessages = options.maxMessages ?? 200;
  const socketFactory = options.socketFactory ?? defaultSocketFactory;

  const storedCursor = await getCursor(options.db, cursorName);
  const subscribeUrl = buildJetstreamSubscribeUrl({
    endpoint: options.endpoint,
    cursor: storedCursor,
    wantedCollections: options.wantedCollections,
  });

  if (options.signal?.aborted) {
    return { processed: 0, skippedInvalid: 0, lastCursor: storedCursor, stopReason: "aborted" };
  }

  let processed = 0;
  let skippedInvalid = 0;
  const parsedStoredCursor = storedCursor !== null ? Number(storedCursor) : Number.NaN;
  let lastCursorValue =
    Number.isSafeInteger(parsedStoredCursor) && parsedStoredCursor >= 0 ? parsedStoredCursor : -1;
  let lastCursorText = storedCursor;
  let stopReason: JetstreamStopReason = "closed";
  let done = false;
  let socket: JetstreamSocketLike | null = null;
  let processingChain = Promise.resolve();
  let resolveDone!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const finish = (reason: JetstreamStopReason) => {
    if (done) {
      return;
    }
    done = true;
    stopReason = reason;
    try {
      socket?.close(1000, reason);
    } catch {
      // Ignore already-closed sockets
    }
    resolveDone();
  };

  const timer = setTimeout(() => finish("max_duration"), maxDurationMs);
  const onAbort = () => finish("aborted");
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    socket = socketFactory(subscribeUrl);
    socket.addEventListener("message", (messageEvent) => {
      if (done) {
        return;
      }
      const parsed = parseJetstreamEvent(messageEvent.data);
      if (!parsed) {
        skippedInvalid += 1;
        return;
      }
      processingChain = processingChain.then(async () => {
        if (done) {
          return;
        }
        try {
          await options.onEvent(parsed, { fetchKnotRecord: options.fetchKnotRecord });
        } catch (error) {
          options.onError?.(error);
          // Stop before advancing cursor past an event whose handler failed so the next burst retries it
          finish("error");
          return;
        }
        processed += 1;
        if (parsed.time_us > lastCursorValue) {
          lastCursorValue = parsed.time_us;
          lastCursorText = String(parsed.time_us);
        }
        if (processed >= maxMessages) {
          finish("max_messages");
        }
      });
    });
    socket.addEventListener("close", () => finish("closed"));
    socket.addEventListener("error", () => finish("error"));

    await finished;
    await processingChain;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    if (lastCursorText !== null && lastCursorText !== storedCursor) {
      await setCursor(options.db, cursorName, lastCursorText);
    }
  }

  return {
    processed,
    skippedInvalid,
    lastCursor: lastCursorText,
    stopReason,
  };
}

export interface JetstreamLoopOptions {
  db: SqlDatabase;
  endpoint: string;
  cursorName?: string;
  wantedCollections?: readonly string[];
  onEvent: (
    event: JetstreamEvent,
    context: { fetchKnotRecord?: KnotRecordFetcher },
  ) => Promise<void>;
  fetchKnotRecord?: KnotRecordFetcher;
  socketFactory?: JetstreamSocketFactory;
  signal?: AbortSignal;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  burstMaxDurationMs?: number;
  burstMaxMessages?: number;
  onError?: (error: unknown) => void;
}

export interface JetstreamLoopHandle {
  stop(): Promise<void>;
  done: Promise<void>;
}

function delayWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function startJetstreamLoop(options: JetstreamLoopOptions): JetstreamLoopHandle {
  validateJetstreamEndpoint(options.endpoint);
  const internalAbort = new AbortController();
  const initialBackoffMs = options.initialBackoffMs ?? 500;
  const maxBackoffMs = options.maxBackoffMs ?? 30_000;
  const onExternalAbort = () => internalAbort.abort();
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const done = (async () => {
    let backoffMs = initialBackoffMs;
    try {
      while (!internalAbort.signal.aborted) {
        let result: JetstreamBurstResult;
        try {
          result = await drainJetstreamBurst({
            db: options.db,
            endpoint: options.endpoint,
            cursorName: options.cursorName,
            wantedCollections: options.wantedCollections,
            maxDurationMs: options.burstMaxDurationMs ?? 60_000,
            maxMessages: options.burstMaxMessages ?? 1000,
            onEvent: options.onEvent,
            fetchKnotRecord: options.fetchKnotRecord,
            socketFactory: options.socketFactory,
            signal: internalAbort.signal,
            onError: options.onError,
          });
        } catch (error) {
          options.onError?.(error);
          await delayWithSignal(backoffMs, internalAbort.signal);
          backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
          continue;
        }
        if (result.stopReason === "aborted") {
          break;
        }
        if (result.stopReason === "max_duration" || result.stopReason === "max_messages") {
          backoffMs = initialBackoffMs;
          continue;
        }
        await delayWithSignal(backoffMs, internalAbort.signal);
        backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
      }
    } finally {
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  })();

  return {
    done,
    async stop(): Promise<void> {
      internalAbort.abort();
      await done;
    },
  };
}
