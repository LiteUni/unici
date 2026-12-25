import { describe, expect, it } from "vitest";
import { createLibsqlDatabase } from "../../../src/server/db/libsql.ts";
import { createNodeSqliteDatabase, runMigrations } from "../../../src/server/db/node-sqlite.ts";
import {
  addEvalBinding,
  appendLogChunk,
  completeAttempt,
  createAttempt,
  escalateResourceLedger,
  findOrCreateEvaluation,
  gcLogChunksBefore,
  getCursor,
  getProviderCooldown,
  getResourceLedgerEntry,
  listAttemptsForBuild,
  listEvalBindings,
  onBuildTerminal,
  readLogChunks,
  recordAttemptHeartbeat,
  setCursor,
  setProviderCooldown,
  upsertBuildPlan,
  upsertJobset,
  upsertProject,
} from "../../../src/server/db/repository.ts";
import { decodeUtf8 } from "../../../src/shared/encoding.ts";

describe("repository", () => {
  it("runs migrations idempotently and manages evaluation, multi-output build DAG, attempts, ledger, logs, cooldowns, and cursors", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      const firstRun = await runMigrations(db);
      expect(firstRun).toContain("0001_init.sql");
      const secondRun = await runMigrations(db);
      expect(secondRun).toEqual([]);

      const project = await upsertProject(db, {
        slug: "acme/widgets",
        displayName: "Widgets",
        forge: "github",
        repoUrl: "https://github.com/acme/widgets",
      });
      const jobset = await upsertJobset(db, {
        projectId: project.id,
        name: "main",
        branch: "main",
        flakeRef: "github:acme/widgets",
      });

      const eval1 = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "abc123",
      });
      expect(eval1.created).toBe(true);
      expect(eval1.evaluation.runSeq).toBe(1);

      const dedup = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "abc123",
      });
      expect(dedup.created).toBe(false);
      expect(dedup.evaluation.id).toBe(eval1.evaluation.id);

      const retryEval = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "abc123",
        retry: true,
      });
      expect(retryEval.created).toBe(true);
      expect(retryEval.evaluation.runSeq).toBe(2);

      await addEvalBinding(db, {
        evaluationId: eval1.evaluation.id,
        platform: "github",
        repoFullName: "acme/widgets",
        workflowRunId: "100",
        prNumber: 42,
      });
      await addEvalBinding(db, {
        evaluationId: eval1.evaluation.id,
        platform: "tangled",
        repoDid: "did:web:knot.example.com",
        repoName: "widgets",
        pipelineId: "pipe-1",
      });
      expect(await listEvalBindings(db, eval1.evaluation.id)).toHaveLength(2);

      // Multi-output builds sharing attrPath+system collapse into a single build row with multiple outputs
      const builds = await upsertBuildPlan(db, {
        evaluationId: eval1.evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.x86_64-linux.lib",
            system: "x86_64-linux",
            drvPath: "/nix/store/lib.drv",
            nixName: "lib-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/lib-out" }],
          },
          {
            attrPath: "packages.x86_64-linux.lib",
            system: "x86_64-linux",
            drvPath: "/nix/store/lib.drv",
            nixName: "lib-1.0",
            outputs: [{ name: "dev", outPath: "/nix/store/lib-dev" }],
          },
          {
            attrPath: "packages.x86_64-linux.app",
            system: "x86_64-linux",
            drvPath: "/nix/store/app.drv",
            nixName: "app-1.0",
            dependsOnDrvPaths: ["/nix/store/lib.drv"],
            outputs: [{ name: "out", outPath: "/nix/store/app-out" }],
          },
          {
            attrPath: "packages.x86_64-linux.suite",
            system: "x86_64-linux",
            drvPath: "/nix/store/suite.drv",
            nixName: "suite-1.0",
            dependsOnDrvPaths: ["/nix/store/app.drv"],
            outputs: [{ name: "out", outPath: "/nix/store/suite-out" }],
          },
        ],
      });
      expect(builds).toHaveLength(3);
      const libBuild = builds.find((b) => b.drvPath === "/nix/store/lib.drv");
      const appBuild = builds.find((b) => b.drvPath === "/nix/store/app.drv");
      const suiteBuild = builds.find((b) => b.drvPath === "/nix/store/suite.drv");
      expect(libBuild?.outputs.map((o) => o.name)).toEqual(["dev", "out"]);
      expect(libBuild?.status).toBe("queued");
      expect(appBuild?.status).toBe("blocked");
      expect(suiteBuild?.status).toBe("blocked");

      const attempt = await createAttempt(db, {
        buildId: libBuild!.id,
        providerId: "github-actions",
        memoryMbHint: 4096,
      });
      expect(attempt.attemptNo).toBe(1);
      expect(
        await recordAttemptHeartbeat(db, { attemptId: attempt.id, runnerName: "runner-1" }),
      ).toBe(true);
      const finishedAttempt = await completeAttempt(db, {
        attemptId: attempt.id,
        status: "build_error",
        failureKind: "drv_failed",
        exitCode: 1,
      });
      expect(finishedAttempt?.status).toBe("build_error");
      expect(await listAttemptsForBuild(db, libBuild!.id)).toHaveLength(1);

      const propagated = await onBuildTerminal(db, {
        buildId: libBuild!.id,
        status: "failed_build",
      });
      expect(propagated.dependencyFailedBuildIds).toEqual([appBuild!.id, suiteBuild!.id]);

      const ledger1 = await escalateResourceLedger(db, {
        projectId: project.id,
        attrPath: "packages.x86_64-linux.lib",
        system: "x86_64-linux",
        minMemoryMb: 8192,
        minDiskGb: 30,
        lastFailureKind: "oom",
      });
      expect(ledger1.escalationCount).toBe(1);
      const ledger2 = await escalateResourceLedger(db, {
        projectId: project.id,
        attrPath: "packages.x86_64-linux.lib",
        system: "x86_64-linux",
        minMemoryMb: 4096,
        minDiskGb: 50,
        lastFailureKind: "enospc",
      });
      expect(ledger2.minMemoryMb).toBe(8192);
      expect(ledger2.minDiskGb).toBe(50);
      expect(ledger2.escalationCount).toBe(2);
      expect(
        await getResourceLedgerEntry(db, project.id, "packages.x86_64-linux.lib", "x86_64-linux"),
      ).toEqual(ledger2);

      const id1 = await appendLogChunk(db, {
        buildId: libBuild!.id,
        attemptId: attempt.id,
        payload: "line 1\n",
      });
      const id2 = await appendLogChunk(db, {
        buildId: libBuild!.id,
        attemptId: attempt.id,
        payload: "line 2\n",
      });
      const read = await readLogChunks(db, { buildId: libBuild!.id, afterId: id1 });
      expect(read).toHaveLength(1);
      expect(decodeUtf8(read[0]!.payload)).toBe("line 2\n");
      expect(await gcLogChunksBefore(db, { upToId: id1, batchSize: 10 })).toBe(1);
      expect(await readLogChunks(db, { buildId: libBuild!.id, afterId: 0 })).toHaveLength(1);
      expect(id2).toBeGreaterThan(id1);

      await setProviderCooldown(db, {
        providerId: "github-actions",
        cooldownUntil: 1_900_000_000,
        reason: "rate_limited",
      });
      expect((await getProviderCooldown(db, "github-actions"))?.reason).toBe("rate_limited");

      await setCursor(db, "jetstream_time_us", "1700000000000000");
      expect(await getCursor(db, "jetstream_time_us")).toBe("1700000000000000");
    } finally {
      db.close();
    }
  });

  it("rejects embedded credentials and authToken query parameters in LIBSQL_URL", () => {
    expect(() => createLibsqlDatabase({ url: "https://user:pass@db.example.com" })).toThrow(
      "embedded credentials",
    );
    expect(() => createLibsqlDatabase({ url: "libsql://db.example.com?authToken=secret" })).toThrow(
      "authToken query parameter",
    );
  });
});
