import { describe, expect, it } from "vitest";
import {
  createNodeSqliteDatabase,
  runMigrations,
} from "../../../../packages/server/src/db/node-sqlite.ts";
import {
  getCursor,
  listEvalBindings,
  listJobsetsForProject,
  setCursor,
  upsertProject,
} from "../../../../packages/server/src/db/repository.ts";
import {
  buildJetstreamSubscribeUrl,
  createSpindleJetstreamEventHandler,
  defaultJetstreamCollections,
  defaultJetstreamCursorName,
  drainJetstreamBurst,
  startJetstreamLoop,
  validateJetstreamEndpoint,
  type JetstreamEvent,
  type JetstreamSocketLike,
} from "../../../../packages/server/src/facades/spindle/jetstream.ts";

class FakeJetstreamSocket implements JetstreamSocketLike {
  private readonly listeners = {
    message: new Set<(event: { data: unknown }) => void>(),
    close: new Set<() => void>(),
    error: new Set<(event: unknown) => void>(),
  };
  closed = false;

  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(
    type: "message" | "close" | "error",
    listener: ((event: { data: unknown }) => void) | (() => void) | ((event: unknown) => void),
  ): void {
    if (type === "message") {
      this.listeners.message.add(listener as (event: { data: unknown }) => void);
    } else if (type === "close") {
      this.listeners.close.add(listener as () => void);
    } else {
      this.listeners.error.add(listener as (event: unknown) => void);
    }
  }

  emitMessage(data: unknown): void {
    for (const listener of this.listeners.message) {
      listener({ data });
    }
  }

  emitClose(): void {
    for (const listener of this.listeners.close) {
      listener();
    }
  }

  emitError(error: unknown): void {
    for (const listener of this.listeners.error) {
      listener(error);
    }
  }

  close(): void {
    this.closed = true;
  }
}

describe("jetstream URL validation", () => {
  it("allows wss everywhere and ws only on localhost, encoding cursor and collections", () => {
    expect(validateJetstreamEndpoint("wss://jetstream.example.com/subscribe").protocol).toBe(
      "wss:",
    );
    expect(validateJetstreamEndpoint("ws://127.0.0.1:6008/subscribe").protocol).toBe("ws:");
    expect(() => validateJetstreamEndpoint("ws://jetstream.example.com/subscribe")).toThrow();
    expect(() => validateJetstreamEndpoint("wss://127.0.0.1/subscribe")).toThrow();
    expect(() => validateJetstreamEndpoint("wss://10.0.0.1/subscribe")).toThrow();
    expect(() => validateJetstreamEndpoint("wss://user:pass@jetstream.example.com")).toThrow();

    const url = new URL(
      buildJetstreamSubscribeUrl({
        endpoint: "wss://jetstream.example.com/subscribe",
        cursor: "1700000000000100",
        wantedCollections: defaultJetstreamCollections,
      }),
    );
    expect(url.searchParams.get("cursor")).toBe("1700000000000100");
    expect(url.searchParams.getAll("wantedCollections")).toEqual([
      "org.tangled.repo.pull",
      "org.tangled.repo.pull.patch",
      "org.tangled.track.ticket",
      "org.tangled.review.patch",
    ]);
  });
});

describe("drainJetstreamBurst", () => {
  it("replays from stored cursor, skips invalid JSON, persists monotonic time_us, and invokes knot fetcher", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      await setCursor(db, defaultJetstreamCursorName, "100");

      const seenUrls: string[] = [];
      const events: JetstreamEvent[] = [];
      let knotFetchCount = 0;

      const result = await drainJetstreamBurst({
        db,
        endpoint: "wss://jetstream.example.com/subscribe",
        maxMessages: 2,
        maxDurationMs: 250,
        fetchKnotRecord: async () => {
          knotFetchCount += 1;
          return { title: "Private PR" };
        },
        socketFactory: (url) => {
          seenUrls.push(url);
          const socket = new FakeJetstreamSocket();
          queueMicrotask(() => {
            socket.emitMessage("not-json");
            socket.emitMessage(JSON.stringify({ invalid: true }));
            socket.emitMessage(
              JSON.stringify({
                did: "did:plc:alice123",
                time_us: 150,
                kind: "commit",
                commit: {
                  rev: "rev1",
                  operation: "create",
                  collection: "org.tangled.repo.pull",
                  rkey: "pull-1",
                },
              }),
            );
            socket.emitMessage(
              JSON.stringify({
                did: "did:plc:alice123",
                time_us: 200,
                kind: "commit",
                commit: {
                  rev: "rev2",
                  operation: "create",
                  collection: "org.tangled.repo.pull.patch",
                  rkey: "patch-1",
                },
              }),
            );
          });
          return socket;
        },
        onEvent: async (event, context) => {
          events.push(event);
          if (event.kind === "commit" && event.commit.collection === "org.tangled.repo.pull") {
            await context.fetchKnotRecord?.({
              did: event.did,
              collection: event.commit.collection,
              rkey: event.commit.rkey,
            });
          }
        },
      });

      expect(new URL(seenUrls[0]!).searchParams.get("cursor")).toBe("100");
      expect(result).toEqual({
        processed: 2,
        skippedInvalid: 2,
        lastCursor: "200",
        stopReason: "max_messages",
      });
      expect(knotFetchCount).toBe(1);
      expect(events).toHaveLength(2);
      expect(await getCursor(db, defaultJetstreamCursorName)).toBe("200");
    } finally {
      db.close();
    }
  });

  it("stops before advancing cursor past a handler error so the next burst retries", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const errors: unknown[] = [];

      const result = await drainJetstreamBurst({
        db,
        endpoint: "wss://jetstream.example.com/subscribe",
        maxDurationMs: 250,
        onError: (err) => errors.push(err),
        socketFactory: () => {
          const socket = new FakeJetstreamSocket();
          queueMicrotask(() => {
            socket.emitMessage(
              JSON.stringify({
                did: "did:plc:alice123",
                time_us: 101,
                kind: "commit",
                commit: {
                  rev: "rev1",
                  operation: "create",
                  collection: "org.tangled.repo.pull",
                  rkey: "ok-1",
                },
              }),
            );
            socket.emitMessage(
              JSON.stringify({
                did: "did:plc:alice123",
                time_us: 102,
                kind: "commit",
                commit: {
                  rev: "rev2",
                  operation: "create",
                  collection: "org.tangled.repo.pull",
                  rkey: "fail-2",
                },
              }),
            );
          });
          return socket;
        },
        onEvent: async (event) => {
          if (event.kind === "commit" && event.commit.rkey === "fail-2") {
            throw new Error("db busy");
          }
        },
      });

      expect(result).toEqual({
        processed: 1,
        skippedInvalid: 0,
        lastCursor: "101",
        stopReason: "error",
      });
      expect(errors).toHaveLength(1);
      expect(await getCursor(db, defaultJetstreamCursorName)).toBe("101");
    } finally {
      db.close();
    }
  });

  it("stops on maxDurationMs when stream stays open", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const socket = new FakeJetstreamSocket();
      const result = await drainJetstreamBurst({
        db,
        endpoint: "wss://jetstream.example.com/subscribe",
        maxDurationMs: 25,
        socketFactory: () => socket,
        onEvent: async () => {},
      });
      expect(result.stopReason).toBe("max_duration");
      expect(socket.closed).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("startJetstreamLoop", () => {
  it("reconnects with stored cursor after close and stops cleanly via handle.stop()", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const cursorsSeen: Array<string | null> = [];
      let connectionCount = 0;

      const handle = startJetstreamLoop({
        db,
        endpoint: "wss://jetstream.example.com/subscribe",
        initialBackoffMs: 10,
        maxBackoffMs: 20,
        burstMaxDurationMs: 100,
        socketFactory: (url) => {
          connectionCount += 1;
          cursorsSeen.push(new URL(url).searchParams.get("cursor"));
          const socket = new FakeJetstreamSocket();
          if (connectionCount === 1) {
            queueMicrotask(() => {
              socket.emitMessage(
                JSON.stringify({
                  did: "did:plc:alice123",
                  time_us: 300,
                  kind: "commit",
                  commit: {
                    rev: "rev1",
                    operation: "create",
                    collection: "org.tangled.repo.pull",
                    rkey: "pull-1",
                  },
                }),
              );
              setTimeout(() => socket.emitClose(), 5);
            });
          } else {
            queueMicrotask(() => {
              void handle.stop();
            });
          }
          return socket;
        },
        onEvent: async () => {},
      });

      await handle.done;
      expect(connectionCount).toBe(2);
      expect(cursorsSeen).toEqual([null, "300"]);
    } finally {
      db.close();
    }
  });
});

describe("createSpindleJetstreamEventHandler", () => {
  it("ingests valid PR, patch, and ticket events idempotently with pull-<rkey> jobsets", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const repoDid = "did:plc:singleowner";
      const project = await upsertProject(db, {
        slug: `${repoDid}/widgets`,
        displayName: "widgets",
        forge: "tangled",
        repoUrl: `https://knot.example.com/${repoDid}/widgets`,
        defaultBranch: "main",
      });

      const handler = createSpindleJetstreamEventHandler({ db });
      const pullEvent: JetstreamEvent = {
        did: "did:plc:contributor",
        time_us: 1,
        kind: "commit",
        commit: {
          rev: "r1",
          operation: "create",
          collection: "org.tangled.repo.pull",
          rkey: "pr10",
          record: {
            target: {
              repo: `at://${repoDid}/org.tangled.repo/3repo`,
              branch: "main",
            },
            source: { sha: "sha-pr-10", branch: "feat" },
          },
        },
      };
      // Unverified third-party contributor event without fetchKnotRecord is dropped
      await handler(pullEvent, {});
      expect(await listJobsetsForProject(db, project.id)).toHaveLength(0);

      await handler(pullEvent, { fetchKnotRecord: async () => pullEvent.commit.record ?? null });
      // Replaying the same event must not duplicate eval_bindings
      await handler(pullEvent, { fetchKnotRecord: async () => pullEvent.commit.record ?? null });

      const patchEvent: JetstreamEvent = {
        did: "did:plc:contributor",
        time_us: 2,
        kind: "commit",
        commit: {
          rev: "r2",
          operation: "update",
          collection: "org.tangled.review.patch",
          rkey: "patch-round-2",
          record: {
            repo: `${repoDid}/widgets`,
            ticket: `at://${repoDid}/org.tangled.track.ticket/tkt7`,
            head: "sha-patch-7",
            targetBranch: "release",
          },
        },
      };
      await handler(patchEvent, { fetchKnotRecord: async () => patchEvent.commit.record ?? null });

      const knotFallbackEvent: JetstreamEvent = {
        did: "did:plc:contributor",
        time_us: 3,
        kind: "commit",
        commit: {
          rev: "r3",
          operation: "create",
          collection: "org.tangled.repo.pull.patch",
          rkey: "patch-knot",
        },
      };
      let knotFetchCount = 0;
      await handler(knotFallbackEvent, {
        fetchKnotRecord: async () => {
          knotFetchCount += 1;
          return {
            target: { branch: "main", repo: `${repoDid}/widgets` },
            commit: "sha-from-knot",
          };
        },
      });
      // Reuse the initial knot lookup instead of fetching again to verify third-party DID
      expect(knotFetchCount).toBe(1);

      const ticketPrEvent: JetstreamEvent = {
        did: repoDid,
        time_us: 4,
        kind: "commit",
        commit: {
          rev: "r4",
          operation: "create",
          collection: "org.tangled.track.ticket",
          rkey: "tkt8",
          record: {
            targetBranch: "main",
            rev: "sha-ticket-8",
          },
        },
      };
      await handler(ticketPrEvent, {});

      const jobsets = await listJobsetsForProject(db, project.id);
      expect(jobsets.map((jobset) => jobset.name)).toEqual([
        "pull-patch-knot",
        "pull-pr10",
        "pull-tkt7",
        "pull-tkt8",
      ]);

      const evals = await db.all<{ id: string; commit_sha: string; trust_tier: string }>(
        "SELECT id, commit_sha, trust_tier FROM evaluations ORDER BY commit_sha ASC",
      );
      expect(evals.map((row) => [row.commit_sha, row.trust_tier])).toEqual([
        ["sha-from-knot", "ephemeral_sandboxed"],
        ["sha-patch-7", "ephemeral_sandboxed"],
        ["sha-pr-10", "ephemeral_sandboxed"],
        ["sha-ticket-8", "ephemeral_sandboxed"],
      ]);

      const prEval = evals.find((row) => row.commit_sha === "sha-pr-10")!;
      const prBindings = await listEvalBindings(db, prEval.id);
      expect(prBindings).toHaveLength(1);
      expect(prBindings[0]).toMatchObject({
        platform: "tangled",
        repoDid,
        repoName: "widgets",
        pullRkey: "pr10",
      });

      // Third-party event uses authoritative knot record instead of spoofed event.commit.record
      const spoofedPullEvent: JetstreamEvent = {
        did: "did:plc:contributor",
        time_us: 10,
        kind: "commit",
        commit: {
          rev: "r10",
          operation: "create",
          collection: "org.tangled.repo.pull",
          rkey: "pr-auth",
          record: {
            target: { repo: `${repoDid}/widgets`, branch: "main" },
            source: { sha: "sha-spoofed" },
          },
        },
      };
      await handler(spoofedPullEvent, {
        fetchKnotRecord: async () => ({
          target: { repo: `${repoDid}/widgets`, branch: "main" },
          source: { sha: "sha-authoritative" },
        }),
      });
      const authEval = await db.first<{ commit_sha: string }>(
        "SELECT commit_sha FROM evaluations WHERE commit_sha IN ('sha-spoofed', 'sha-authoritative')",
      );
      expect(authEval?.commit_sha).toBe("sha-authoritative");
    } finally {
      db.close();
    }
  });

  it("skips unregistered repos, ambiguous DIDs, disabled projects, plain issues, malformed records, and missing SHAs", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      await upsertProject(db, {
        slug: "did:plc:multi/repo-a",
        displayName: "repo-a",
        forge: "tangled",
        repoUrl: "https://knot.example.com/did:plc:multi/repo-a",
      });
      await upsertProject(db, {
        slug: "did:plc:multi/repo-b",
        displayName: "repo-b",
        forge: "tangled",
        repoUrl: "https://knot.example.com/did:plc:multi/repo-b",
      });
      await upsertProject(db, {
        slug: "did:plc:disabled/repo",
        displayName: "repo",
        forge: "tangled",
        repoUrl: "https://knot.example.com/did:plc:disabled/repo",
        enabled: false,
      });

      const handler = createSpindleJetstreamEventHandler({ db });
      const events: JetstreamEvent[] = [
        {
          did: "did:plc:unknown",
          time_us: 1,
          kind: "commit",
          commit: {
            rev: "r1",
            operation: "create",
            collection: "org.tangled.repo.pull",
            rkey: "u1",
            record: { source: { sha: "sha-1" } },
          },
        },
        {
          did: "did:plc:multi",
          time_us: 2,
          kind: "commit",
          commit: {
            rev: "r2",
            operation: "create",
            collection: "org.tangled.repo.pull",
            rkey: "m1",
            record: {
              target: { repo: "at://did:plc:multi/org.tangled.repo/3ambig" },
              source: { sha: "sha-2" },
            },
          },
        },
        {
          did: "did:plc:disabled",
          time_us: 3,
          kind: "commit",
          commit: {
            rev: "r3",
            operation: "create",
            collection: "org.tangled.repo.pull",
            rkey: "d1",
            record: { repo: "did:plc:disabled/repo", source: { sha: "sha-3" } },
          },
        },
        {
          did: "did:plc:multi",
          time_us: 4,
          kind: "commit",
          commit: {
            rev: "r4",
            operation: "create",
            collection: "org.tangled.track.ticket",
            rkey: "issue1",
            record: { repo: "did:plc:multi/repo-a", rev: "sha-4" },
          },
        },
        {
          did: "did:plc:multi",
          time_us: 5,
          kind: "commit",
          commit: {
            rev: "r5",
            operation: "create",
            collection: "org.tangled.repo.pull",
            rkey: "bad1",
            record: { repo: "did:plc:multi/repo-a", source: 123 },
          },
        },
        {
          did: "did:plc:multi",
          time_us: 6,
          kind: "commit",
          commit: {
            rev: "r6",
            operation: "create",
            collection: "org.tangled.repo.pull",
            rkey: "nosha",
            record: { repo: "did:plc:multi/repo-a", target: { branch: "main" } },
          },
        },
      ];

      for (const event of events) {
        await handler(event, {});
      }

      const evalCount = await db.first<{ total: number }>(
        "SELECT COUNT(*) AS total FROM evaluations",
      );
      expect(evalCount?.total).toBe(0);
    } finally {
      db.close();
    }
  });

  it("matches bare repoDid against a linked GitHub project", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const project = await upsertProject(db, {
        slug: "acme/linked-repo",
        displayName: "acme/linked-repo",
        forge: "github",
        repoUrl: "https://github.com/acme/linked-repo",
        defaultBranch: "main",
      });
      await db.run("UPDATE projects SET repo_did = ?, knot_did = ? WHERE id = ?", [
        "did:plc:linkedrepo",
        "did:web:knot.example.com",
        project.id,
      ]);

      const handler = createSpindleJetstreamEventHandler({ db });
      await handler(
        {
          did: "did:plc:linkedrepo",
          time_us: 1,
          kind: "commit",
          commit: {
            rev: "r1",
            operation: "create",
            collection: "org.tangled.repo.pull",
            rkey: "pr-linked",
            record: {
              target: {
                repo: "at://did:plc:linkedrepo/org.tangled.repo/3repo",
                branch: "main",
              },
              source: { sha: "sha-linked-1" },
            },
          },
        },
        {},
      );
      const evalRow = await db.first<{ id: string; project_id: string; commit_sha: string }>(
        "SELECT id, project_id, commit_sha FROM evaluations WHERE commit_sha = 'sha-linked-1'",
      );
      expect(evalRow?.project_id).toBe(project.id);
      const bindings = await listEvalBindings(db, evalRow!.id);
      expect(bindings[0]).toMatchObject({
        platform: "tangled",
        repoDid: "did:plc:linkedrepo",
        pullRkey: "pr-linked",
      });
    } finally {
      db.close();
    }
  });
});
