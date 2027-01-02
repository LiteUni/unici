import * as v from "valibot";
import { describe, expect, it } from "vitest";
import {
  uiBuildDetailResponseSchema,
  uiBuildLogsResponseSchema,
  uiEvaluationDetailResponseSchema,
  uiInfrastructureResponseSchema,
  uiJobHistoryResponseSchema,
  uiJobsetDetailResponseSchema,
  uiJobsetEvalsResponseSchema,
  uiOverviewResponseSchema,
  uiPipelinesResponseSchema,
  uiProjectDetailResponseSchema,
  uiProjectsResponseSchema,
  type Evaluation,
} from "../../../packages/shared/src/index.ts";
import { createApp } from "../../../packages/server/src/app.ts";
import { loadServerConfig } from "../../../packages/server/src/config/config.ts";
import {
  createNodeSqliteDatabase,
  runMigrations,
} from "../../../packages/server/src/db/node-sqlite.ts";
import {
  addEvalBinding,
  appendLogChunk,
  completeAttempt,
  createAttempt,
  escalateResourceLedger,
  findOrCreateEvaluation,
  onBuildTerminal,
  setEvaluationFlakeLock,
  setProviderCooldown,
  upsertBuildPlan,
  upsertJobset,
  upsertProject,
} from "../../../packages/server/src/db/repository.ts";
import type { FlakeLock } from "../../../packages/server/src/facades/hydra/diff.ts";

function makeLock(rev: string): FlakeLock {
  return {
    version: 7,
    root: "root",
    nodes: {
      root: { inputs: { nixpkgs: "nixpkgs" } },
      nixpkgs: {
        locked: {
          type: "github",
          owner: "NixOS",
          repo: "nixpkgs",
          rev,
          narHash: `sha256-${rev.slice(0, 8)}`,
          lastModified: 1_700_000_000,
        },
      },
    },
  };
}

describe("workbench /api/v1/ui/* endpoints", () => {
  it("validates every UI response schema, enforces public visibility, handles 404/409 hydraId, polls logs, and redacts secrets", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const pubProject = await upsertProject(db, {
        slug: "acme/wb",
        displayName: "Workbench",
        description: "Public demo",
        forge: "github",
        repoUrl: "https://github.com/acme/wb",
      });
      const privProject = await upsertProject(db, {
        slug: "acme/secret",
        displayName: "Secret",
        forge: "github",
        repoUrl: "https://github.com/acme/secret",
        visibility: "private",
      });
      const jobset = await upsertJobset(db, {
        projectId: pubProject.id,
        name: "main",
        branch: "main",
        flakeRef: "github:acme/wb",
      });
      const privJobset = await upsertJobset(db, {
        projectId: privProject.id,
        name: "main",
        branch: "main",
      });

      const eval1 = await findOrCreateEvaluation(db, {
        projectId: pubProject.id,
        jobsetId: jobset.id,
        commitSha: "1111aaaa1111",
        gitRef: "refs/heads/main",
        flakeRef: "github:acme/wb/1111aaaa1111",
      });
      await setEvaluationFlakeLock(
        db,
        eval1.evaluation.id,
        JSON.stringify(makeLock("rev11111111")),
      );
      const eval1Builds = await upsertBuildPlan(db, {
        evaluationId: eval1.evaluation.id,
        projectId: pubProject.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages/nested/app.cli",
            system: "x86_64-linux",
            drvPath: "/nix/store/wb-1.drv",
            nixName: "app-cli-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/wb-1-out", narSize: 1024 }],
          },
        ],
      });
      await onBuildTerminal(db, { buildId: eval1Builds[0]!.id, status: "succeeded" });
      await db.run("UPDATE evaluations SET status = 'succeeded' WHERE id = ?", [
        eval1.evaluation.id,
      ]);

      const eval2 = await findOrCreateEvaluation(db, {
        projectId: pubProject.id,
        jobsetId: jobset.id,
        commitSha: "2222bbbb2222",
        gitRef: "refs/heads/main",
        flakeRef: "github:acme/wb/2222bbbb2222",
      });
      await db.run("UPDATE evaluations SET created_at = ?, status = 'running' WHERE id = ?", [
        eval1.evaluation.createdAt + 1000,
        eval2.evaluation.id,
      ]);
      await setEvaluationFlakeLock(
        db,
        eval2.evaluation.id,
        JSON.stringify(makeLock("rev22222222")),
      );
      await addEvalBinding(db, {
        evaluationId: eval2.evaluation.id,
        platform: "github",
        repoFullName: "acme/wb",
        workflowRunId: "555",
        prNumber: 7,
      });
      const eval2Builds = await upsertBuildPlan(db, {
        evaluationId: eval2.evaluation.id,
        projectId: pubProject.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages/nested/app.cli",
            system: "x86_64-linux",
            drvPath: "/nix/store/wb-2.drv",
            nixName: "app-cli-1.1",
            outputs: [{ name: "out", outPath: "/nix/store/wb-2-out", narSize: 2048 }],
          },
          {
            attrPath: "packages/nested/app.cli",
            system: "aarch64-linux",
            drvPath: "/nix/store/wb-2-arm.drv",
            nixName: "app-cli-1.1",
            isCached: true,
            outputs: [{ name: "out", outPath: "/nix/store/wb-2-arm-out" }],
          },
        ],
      });
      const x86Build = eval2Builds.find((build) => build.system === "x86_64-linux")!;
      const failedAttempt = await createAttempt(db, {
        buildId: x86Build.id,
        providerId: "cnb-main",
        runnerName: "cnb-1",
      });
      await completeAttempt(db, {
        attemptId: failedAttempt.id,
        status: "infra_error",
        failureKind: "oom",
        failureMessage: "Out of memory",
      });
      const activeAttempt = await createAttempt(db, {
        buildId: x86Build.id,
        providerId: "circle-main",
        runnerName: "circle-2",
      });
      await onBuildTerminal(db, { buildId: x86Build.id, status: "failed_build" });
      await db.run("UPDATE attempts SET status = 'running' WHERE id = ?", [activeAttempt.id]);

      await escalateResourceLedger(db, {
        projectId: pubProject.id,
        attrPath: "packages/nested/app.cli",
        system: "x86_64-linux",
        minMemoryMb: 16_384,
        minDiskGb: 80,
        minTimeoutSec: 3600,
        lastFailureKind: "oom",
      });
      await escalateResourceLedger(db, {
        projectId: privProject.id,
        attrPath: "packages.private",
        system: "x86_64-linux",
        minMemoryMb: 32_768,
        minDiskGb: 100,
        minTimeoutSec: 3600,
        lastFailureKind: "oom",
      });

      const chunk1 = await appendLogChunk(db, {
        buildId: x86Build.id,
        attemptId: failedAttempt.id,
        stream: "stdout",
        payload: "line 1\n",
      });
      const chunk2 = await appendLogChunk(db, {
        buildId: x86Build.id,
        attemptId: activeAttempt.id,
        stream: "stderr",
        payload: "line 2\n",
      });
      const chunk3 = await appendLogChunk(db, {
        buildId: x86Build.id,
        attemptId: activeAttempt.id,
        stream: "stdout",
        payload: "line 3\n",
      });

      const privEval = await findOrCreateEvaluation(db, {
        projectId: privProject.id,
        jobsetId: privJobset.id,
        commitSha: "privsha0000",
      });
      const [privBuild] = await upsertBuildPlan(db, {
        evaluationId: privEval.evaluation.id,
        projectId: privProject.id,
        jobsetId: privJobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.secret",
            system: "x86_64-linux",
            drvPath: "/nix/store/secret.drv",
            nixName: "secret-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/secret-out" }],
          },
        ],
      });

      await setProviderCooldown(db, {
        providerId: "cnb-main",
        reason: "rate limited",
        cooldownUntil: Date.now() + 60_000,
      });
      await setProviderCooldown(db, {
        providerId: "circle-main",
        reason: "expired reason",
        cooldownUntil: Date.now() - 60_000,
      });

      const config = loadServerConfig({
        UNICI_PUBLIC_BASE_URL: "https://ci.example.com",
        UNICI_SPINDLE_ENABLED: "true",
        UNICI_SPINDLE_DID: "did:web:ci.example.com",
        UNICI_PROVIDERS_JSON: JSON.stringify([
          {
            id: "cnb-main",
            kind: "cnb",
            enabled: true,
            systems: ["x86_64-linux"],
            projects: ["acme/wb"],
            endpoint: "https://user:supersecret@api.cnb.example/v1/path?token=querysecret#frag",
            tokenEnv: "CNB_SECRET_TOKEN",
            metadata: {
              projectSlug: "org/runner",
              maxMemoryMb: "32768",
              priority: "10",
            },
          },
          {
            id: "circle-main",
            kind: "circleci",
            enabled: true,
            systems: ["aarch64-darwin"],
            tokenEnv: "CIRCLE_SECRET_TOKEN",
            metadata: {
              projectSlug: "gh/acme/wb",
            },
          },
        ]),
        UNICI_CACHES_JSON: JSON.stringify([
          {
            id: "attic-main",
            kind: "attic",
            url: "https://cacheuser:cachepass@cache.example:8443/nix?sig=cachequery#top",
            publicKey: "cache.example:RAW_PUBLIC_KEY_MATERIAL",
            priority: 20,
            mainCache: "main",
            prStagingCache: "staging",
            allowPrStagingWrite: true,
            tokenSecretEnv: "ATTIC_SIGNING_SECRET",
          },
          {
            id: "firn-pub",
            kind: "firn",
            url: "https://firn.example/store",
            priority: 30,
          },
        ]),
      });

      const secretValues: Record<string, string> = {
        CNB_SECRET_TOKEN: "TOP_SECRET_CNB_TOKEN",
        CIRCLE_SECRET_TOKEN: "TOP_SECRET_CIRCLE_TOKEN",
        ATTIC_SIGNING_SECRET: "TOP_SECRET_ATTIC_KEY",
      };

      const app = createApp({
        db,
        config,
        // Bypass cache/provider factory URL validation so redaction is tested against raw credentialed URLs
        caches: [],
        providers: [],
        envLookup: (name) => secretValues[name],
        instanceName: "test-unici",
        logChunkLimit: 2,
        loadFlakeLock: async (_evaluation: Evaluation) => null,
      });

      const overview = v.parse(
        uiOverviewResponseSchema,
        await (await app.request("/api/v1/ui/overview")).json(),
      );
      expect(overview.instance).toEqual({
        name: "test-unici",
        spindleEnabled: true,
        spindleDid: "did:web:ci.example.com",
        publicBaseUrl: "https://ci.example.com",
      });
      expect(overview.counts).toEqual({
        projects: 1,
        jobsets: 1,
        runningEvaluations: 1,
        activeAttempts: 1,
        providers: 2,
        caches: 2,
      });
      expect(overview.projects.map((item) => item.project.slug)).toEqual(["acme/wb"]);

      const projects = v.parse(
        uiProjectsResponseSchema,
        await (await app.request("/api/v1/ui/projects")).json(),
      );
      expect(projects.projects).toHaveLength(1);

      const projectDetail = v.parse(
        uiProjectDetailResponseSchema,
        await (await app.request("/api/v1/ui/projects/acme%2Fwb")).json(),
      );
      expect(projectDetail.jobsets[0]?.latestEvaluation?.evaluation.id).toBe(eval2.evaluation.id);
      expect(projectDetail.resourceLedger).toHaveLength(1);
      expect((await app.request("/api/v1/ui/projects/acme%2Fsecret")).status).toBe(404);

      const jobsetDetail = v.parse(
        uiJobsetDetailResponseSchema,
        await (await app.request("/api/v1/ui/jobsets/acme%2Fwb/main?status=failing")).json(),
      );
      expect(jobsetDetail.matrix.rows).toHaveLength(1);
      expect(jobsetDetail.matrix.rows[0]?.cellsByEvalId[eval2.evaluation.id]?.status).toBe(
        "failed_build",
      );

      const evalsPage1 = v.parse(
        uiJobsetEvalsResponseSchema,
        await (await app.request("/api/v1/ui/jobsets/acme%2Fwb/main/evals?limit=1")).json(),
      );
      expect(evalsPage1.evaluations).toHaveLength(1);
      expect(evalsPage1.nextCursor).not.toBeNull();
      const evalsPage2 = v.parse(
        uiJobsetEvalsResponseSchema,
        await (
          await app.request(
            `/api/v1/ui/jobsets/acme%2Fwb/main/evals?limit=1&cursor=${encodeURIComponent(evalsPage1.nextCursor!)}`,
          )
        ).json(),
      );
      expect(evalsPage2.evaluations[0]?.evaluation.id).toBe(eval1.evaluation.id);
      expect(evalsPage2.nextCursor).toBeNull();

      const evalDetail = v.parse(
        uiEvaluationDetailResponseSchema,
        await (await app.request(`/api/v1/ui/evals/${eval2.evaluation.id}`)).json(),
      );
      expect(evalDetail.previousEvaluationId).toBe(eval1.evaluation.id);
      expect(evalDetail.diff.newlyFailing).toHaveLength(1);
      expect(evalDetail.flakeLockDiff?.updated).toHaveLength(1);
      expect(evalDetail.workflows.length).toBeGreaterThanOrEqual(1);
      expect(evalDetail.workflows[0]?.steps.length).toBeGreaterThanOrEqual(1);
      expect(evalDetail.bindings).toHaveLength(1);
      expect((await app.request(`/api/v1/ui/evals/${privEval.evaluation.id}`)).status).toBe(404);

      const buildDetail = v.parse(
        uiBuildDetailResponseSchema,
        await (await app.request(`/api/v1/ui/builds/${x86Build.id}`)).json(),
      );
      expect(buildDetail.attempts).toHaveLength(2);
      expect(buildDetail.reproCommand).toBe(
        "nix build 'github:acme/wb/2222bbbb2222#packages/nested/app.cli'",
      );
      expect(buildDetail.logs.chunks.map((chunk) => chunk.id)).toEqual([chunk1, chunk2]);
      expect(buildDetail.logs.truncated).toBe(true);
      expect(buildDetail.logs.totalBytes).toBe(21);
      expect(buildDetail.logs.nextChunkId).toBe(chunk2);
      expect(buildDetail.logs.isTerminal).toBe(true);

      const buildAllLogs = v.parse(
        uiBuildDetailResponseSchema,
        await (await app.request(`/api/v1/ui/builds/${x86Build.id}?logs=all`)).json(),
      );
      expect(buildAllLogs.logs.chunks.map((chunk) => chunk.id)).toEqual([chunk1, chunk2, chunk3]);
      expect(buildAllLogs.logs.truncated).toBe(false);

      const polledLogs = v.parse(
        uiBuildLogsResponseSchema,
        await (
          await app.request(`/api/v1/ui/builds/${x86Build.id}/logs?afterId=${chunk2}&limit=25`)
        ).json(),
      );
      expect(polledLogs.chunks.map((chunk) => chunk.text)).toEqual(["line 3\n"]);
      expect(polledLogs.nextChunkId).toBe(chunk3);
      expect(polledLogs.totalBytes).toBe(21);
      expect(polledLogs.isTerminal).toBe(true);
      expect((await app.request(`/api/v1/ui/builds/${x86Build.id}/logs?afterId=-1`)).status).toBe(
        400,
      );
      expect((await app.request(`/api/v1/ui/builds/${privBuild!.id}`)).status).toBe(404);
      expect((await app.request(`/api/v1/ui/builds/${privBuild!.id}/logs`)).status).toBe(404);

      const jobHistory = v.parse(
        uiJobHistoryResponseSchema,
        await (
          await app.request(
            "/api/v1/ui/jobs/acme%2Fwb/main/packages/nested/app.cli?system=x86_64-linux",
          )
        ).json(),
      );
      expect(jobHistory.attrPath).toBe("packages/nested/app.cli");
      expect(jobHistory.selectedSystem).toBe("x86_64-linux");
      expect(jobHistory.availableSystems).toEqual(["aarch64-linux", "x86_64-linux"]);
      expect(jobHistory.history).toHaveLength(2);
      expect((await app.request("/api/v1/ui/jobs/acme%2Fsecret/main/packages.secret")).status).toBe(
        404,
      );

      const pipelinesPage = v.parse(
        uiPipelinesResponseSchema,
        await (await app.request("/api/v1/ui/pipelines?status=running&q=2222")).json(),
      );
      expect(pipelinesPage.pipelines).toHaveLength(1);
      expect(pipelinesPage.pipelines[0]?.evaluation.id).toBe(eval2.evaluation.id);
      expect(pipelinesPage.pipelines[0]?.workflowCount).toBe(2);
      expect(pipelinesPage.pipelines[0]?.wsPath).toBe(
        `/xrpc/org.tangled.ci.subscribePipelineLogs?repo=acme%2Fwb&pipeline=${encodeURIComponent(eval2.evaluation.id)}`,
      );
      expect((await app.request("/api/v1/ui/pipelines?status=bogus")).status).toBe(400);

      const infraRes = await app.request("/api/v1/ui/infrastructure");
      expect(infraRes.status).toBe(200);
      const rawInfraText = await infraRes.text();
      for (const forbidden of [
        "TOP_SECRET_CNB_TOKEN",
        "TOP_SECRET_CIRCLE_TOKEN",
        "TOP_SECRET_ATTIC_KEY",
        "CNB_SECRET_TOKEN",
        "CIRCLE_SECRET_TOKEN",
        "ATTIC_SIGNING_SECRET",
        "RAW_PUBLIC_KEY_MATERIAL",
        "supersecret",
        "querysecret",
        "cacheuser",
        "cachepass",
        "cachequery",
        "acme/secret",
      ]) {
        expect(rawInfraText).not.toContain(forbidden);
      }
      const infra = v.parse(uiInfrastructureResponseSchema, JSON.parse(rawInfraText));
      expect(infra.activeAttempts).toHaveLength(1);
      expect(infra.resourceLedger.map((entry) => entry.projectSlug)).toEqual(["acme/wb"]);
      const cnbProvider = infra.providers.find((entry) => entry.id === "cnb-main")!;
      expect(cnbProvider.configured).toBe(true);
      expect(cnbProvider.endpointOrigin).toBe("https://api.cnb.example");
      expect(cnbProvider.maxMemoryMb).toBe(32_768);
      expect(cnbProvider.priority).toBe(10);
      expect(cnbProvider.cooldown?.reason).toBe("rate limited");
      const circleProvider = infra.providers.find((entry) => entry.id === "circle-main")!;
      expect(circleProvider.endpointOrigin).toBe("https://circleci.com");
      expect(circleProvider.cooldown).toBeNull();
      const atticCache = infra.caches.find((entry) => entry.id === "attic-main")!;
      expect(atticCache.origin).toBe("https://cache.example:8443");
      expect(atticCache.hasPublicKey).toBe(true);
      expect(atticCache.writeConfigured).toBe(true);
      const firnCache = infra.caches.find((entry) => entry.id === "firn-pub")!;
      expect(firnCache.hasPublicKey).toBe(false);
      expect(firnCache.writeConfigured).toBe(false);

      // Ambiguous numeric hydra_id returns 409 Conflict
      await db.run("UPDATE evaluations SET hydra_id = ? WHERE id IN (?, ?)", [
        424242,
        eval1.evaluation.id,
        eval2.evaluation.id,
      ]);
      expect((await app.request("/api/v1/ui/evals/424242")).status).toBe(409);

      await db.run("UPDATE builds SET hydra_id = ? WHERE id IN (?, ?)", [
        919191,
        eval1Builds[0]!.id,
        x86Build.id,
      ]);
      expect((await app.request("/api/v1/ui/builds/919191")).status).toBe(409);
      expect((await app.request("/api/v1/ui/builds/919191/logs")).status).toBe(409);
    } finally {
      db.close();
    }
  });
});
