import * as v from "valibot";
import { describe, expect, it } from "vitest";
import { createNodeSqliteDatabase, runMigrations } from "../../../../src/server/db/node-sqlite.ts";
import {
  appendLogChunk,
  completeAttempt,
  createAttempt,
  escalateResourceLedger,
  findOrCreateEvaluation,
  onBuildTerminal,
  recordAttemptHeartbeat,
  upsertBuildPlan,
  upsertJobset,
  upsertProject,
} from "../../../../src/server/db/repository.ts";
import {
  diffEvaluations,
  diffFlakeLocks,
  toHydraNumericId,
  type FlakeLock,
} from "../../../../src/server/facades/hydra/diff.ts";
import { createHydraRoutes } from "../../../../src/server/facades/hydra/hydra.ts";
import {
  hydraBuildSchema,
  hydraEvalListSchema,
  hydraEvalSchema,
  hydraJobsetSchema,
  hydraProjectSchema,
  type Evaluation,
} from "../../../../src/shared/protocol.ts";

function makeLock(
  rev: string,
  extraInputs: Record<string, FlakeLock["nodes"][string]> = {},
): FlakeLock {
  const rootInputs: Record<string, string> = { nixpkgs: "nixpkgs" };
  for (const key of Object.keys(extraInputs)) {
    rootInputs[key] = key;
  }
  return {
    version: 7,
    root: "root",
    nodes: {
      root: { inputs: rootInputs },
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
      ...extraInputs,
    },
  };
}

describe("hydra diff utilities", () => {
  it("computes newlyFailing, newlySucceeding, stillFailing, cached, succeeded, running, blocked, added, and removed", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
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
      });
      const eval1 = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "commit-1",
      });
      const prevBuilds = await upsertBuildPlan(db, {
        evaluationId: eval1.evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.x86_64-linux.regress",
            system: "x86_64-linux",
            drvPath: "/nix/store/regress-1.drv",
            nixName: "regress-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/regress-1-out" }],
          },
          {
            attrPath: "packages.x86_64-linux.fixed",
            system: "x86_64-linux",
            drvPath: "/nix/store/fixed-1.drv",
            nixName: "fixed-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/fixed-1-out" }],
          },
          {
            attrPath: "packages.x86_64-linux.broken",
            system: "x86_64-linux",
            drvPath: "/nix/store/broken-1.drv",
            nixName: "broken-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/broken-1-out" }],
          },
          {
            attrPath: "packages.x86_64-linux.dropped",
            system: "x86_64-linux",
            drvPath: "/nix/store/dropped-1.drv",
            nixName: "dropped-1.0",
            isCached: true,
            outputs: [{ name: "out", outPath: "/nix/store/dropped-1-out" }],
          },
        ],
      });
      for (const build of prevBuilds) {
        if (build.attrPath.endsWith(".regress")) {
          await onBuildTerminal(db, { buildId: build.id, status: "succeeded" });
        } else if (build.attrPath.endsWith(".fixed") || build.attrPath.endsWith(".broken")) {
          await onBuildTerminal(db, { buildId: build.id, status: "failed_build" });
        }
      }
      const prevFinal = await db.all<{ id: string }>(
        "SELECT id FROM builds WHERE evaluation_id = ?",
        [eval1.evaluation.id],
      );
      expect(prevFinal).toHaveLength(4);

      const eval2 = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "commit-2",
      });
      const currBuilds = await upsertBuildPlan(db, {
        evaluationId: eval2.evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.x86_64-linux.regress",
            system: "x86_64-linux",
            drvPath: "/nix/store/regress-2.drv",
            nixName: "regress-2.0",
            outputs: [{ name: "out", outPath: "/nix/store/regress-2-out" }],
          },
          {
            attrPath: "packages.x86_64-linux.fixed",
            system: "x86_64-linux",
            drvPath: "/nix/store/fixed-2.drv",
            nixName: "fixed-2.0",
            outputs: [{ name: "out", outPath: "/nix/store/fixed-2-out" }],
          },
          {
            attrPath: "packages.x86_64-linux.broken",
            system: "x86_64-linux",
            drvPath: "/nix/store/broken-2.drv",
            nixName: "broken-2.0",
            outputs: [{ name: "out", outPath: "/nix/store/broken-2-out" }],
          },
          {
            attrPath: "packages.x86_64-linux.hit",
            system: "x86_64-linux",
            drvPath: "/nix/store/hit-2.drv",
            nixName: "hit-2.0",
            isCached: true,
            outputs: [{ name: "out", outPath: "/nix/store/hit-2-out" }],
          },
          {
            attrPath: "packages.x86_64-linux.dep",
            system: "x86_64-linux",
            drvPath: "/nix/store/dep-2.drv",
            nixName: "dep-2.0",
            outputs: [{ name: "out", outPath: "/nix/store/dep-2-out" }],
          },
          {
            attrPath: "packages.x86_64-linux.waiter",
            system: "x86_64-linux",
            drvPath: "/nix/store/waiter-2.drv",
            nixName: "waiter-2.0",
            dependsOnDrvPaths: ["/nix/store/dep-2.drv"],
            outputs: [{ name: "out", outPath: "/nix/store/waiter-2-out" }],
          },
        ],
      });
      const byAttr = new Map(currBuilds.map((build) => [build.attrPath, build]));
      await onBuildTerminal(db, {
        buildId: byAttr.get("packages.x86_64-linux.regress")!.id,
        status: "failed_build",
      });
      await onBuildTerminal(db, {
        buildId: byAttr.get("packages.x86_64-linux.fixed")!.id,
        status: "succeeded",
      });
      await onBuildTerminal(db, {
        buildId: byAttr.get("packages.x86_64-linux.broken")!.id,
        status: "failed_build",
      });
      await db.run("UPDATE builds SET status = 'running' WHERE id = ?", [
        byAttr.get("packages.x86_64-linux.dep")!.id,
      ]);

      const { loadEvaluationDetail } =
        await import("../../../../src/server/facades/hydra/queries.ts");
      const detail = await loadEvaluationDetail(db, eval2.evaluation.id);
      const diff = diffEvaluations(detail!.previousBuilds, detail!.builds);

      expect(diff.newlyFailing.map((entry) => entry.build.attrPath)).toEqual([
        "packages.x86_64-linux.regress",
      ]);
      expect(diff.newlySucceeding.map((entry) => entry.build.attrPath)).toEqual([
        "packages.x86_64-linux.fixed",
      ]);
      expect(diff.stillFailing.map((entry) => entry.build.attrPath)).toEqual([
        "packages.x86_64-linux.broken",
      ]);
      expect(diff.cached.map((build) => build.attrPath)).toEqual(["packages.x86_64-linux.hit"]);
      expect(diff.succeeded.map((build) => build.attrPath)).toEqual([
        "packages.x86_64-linux.fixed",
      ]);
      expect(diff.running.map((build) => build.attrPath)).toEqual(["packages.x86_64-linux.dep"]);
      expect(diff.blocked.map((build) => build.attrPath)).toEqual(["packages.x86_64-linux.waiter"]);
      expect(diff.added.map((build) => build.attrPath).toSorted()).toEqual([
        "packages.x86_64-linux.dep",
        "packages.x86_64-linux.hit",
        "packages.x86_64-linux.waiter",
      ]);
      expect(diff.removed.map((build) => build.attrPath)).toEqual([
        "packages.x86_64-linux.dropped",
      ]);
    } finally {
      db.close();
    }
  });

  it("diffs flake.lock inputs including added, removed, and updated revisions", () => {
    const prev = makeLock("aaaa1111bbbb2222", {
      oldInput: { locked: { type: "path", path: "./old", narHash: "sha256-old" } },
    });
    const curr = makeLock("cccc3333dddd4444", {
      newInput: { locked: { type: "github", owner: "acme", repo: "lib", rev: "99998888" } },
    });
    const diff = diffFlakeLocks(prev, curr);
    expect(diff).not.toBeNull();
    expect(diff!.updated).toHaveLength(1);
    expect(diff!.updated[0]?.name).toBe("nixpkgs");
    expect(diff!.updated[0]?.previous.rev).toBe("aaaa1111bbbb2222");
    expect(diff!.updated[0]?.current.rev).toBe("cccc3333dddd4444");
    expect(diff!.added.map((item) => item.name)).toEqual(["newInput"]);
    expect(diff!.removed.map((item) => item.name)).toEqual(["oldInput"]);
  });

  it("returns no phantom inputs for prototype keys or self-referential flake.lock paths", () => {
    const untrusted: FlakeLock = {
      version: 7,
      root: "root",
      nodes: {
        root: {
          inputs: {
            cyclic: ["cyclic"],
            protoStr: "toString",
            protoFollow: ["constructor"],
          },
        },
      },
    };
    const diff = diffFlakeLocks(null, untrusted);
    expect(diff?.added).toEqual([]);
  });

  it("renders the Failing section for a first evaluation whose builds all failed", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const project = await upsertProject(db, {
        slug: "acme/first-fail",
        displayName: "First Fail",
        forge: "github",
        repoUrl: "https://github.com/acme/first-fail",
      });
      const jobset = await upsertJobset(db, { projectId: project.id, name: "main" });
      const eval1 = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "first-fail-sha",
      });
      const builds = await upsertBuildPlan(db, {
        evaluationId: eval1.evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.x86_64-linux.broken",
            system: "x86_64-linux",
            drvPath: "/nix/store/broken.drv",
            nixName: "broken-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/broken-out" }],
          },
        ],
      });
      await onBuildTerminal(db, { buildId: builds[0]!.id, status: "failed_build" });

      const app = createHydraRoutes({ db });
      const html = await (await app.request(`/eval/${eval1.evaluation.id}`)).text();
      expect(html).not.toContain("No builds were planned for this evaluation.");
      expect(html).toContain(">Failing<");
      expect(html).toContain("packages.x86_64-linux.broken");
    } finally {
      db.close();
    }
  });
});

describe("hydra routes", () => {
  it("renders a real empty dashboard without dummy projects", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const app = createHydraRoutes({ db });
      const res = await app.request("/");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("vary")).toBe("Accept");
      const html = await res.text();
      expect(html).toContain("No projects configured yet");
      expect(html).toContain("/api/v1/ingest/plan");
      expect(html).not.toContain("acme/widgets");
    } finally {
      db.close();
    }
  });

  it("serves Hydra JSON contracts, multi-output maps, pagination, latest redirects, eval diffs, and attempt timelines", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const project = await upsertProject(db, {
        slug: "acme/widgets",
        displayName: "Widgets",
        description: "Example flake",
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
        commitSha: "111111111111",
        flakeRef: "github:acme/widgets/111111111111",
      });
      const eval1Builds = await upsertBuildPlan(db, {
        evaluationId: eval1.evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.x86_64-linux.cli",
            system: "x86_64-linux",
            drvPath: "/nix/store/aaa-cli.drv",
            nixName: "cli-1.0",
            outputs: [
              { name: "out", outPath: "/nix/store/aaa-cli-out", narSize: 2048 },
              { name: "dev", outPath: "/nix/store/aaa-cli-dev", narSize: 512 },
            ],
          },
        ],
      });
      const build1 = eval1Builds[0]!;
      const attempt1 = await createAttempt(db, {
        buildId: build1.id,
        providerId: "github-actions",
        runnerName: "gh-ubuntu-1",
        memoryMbHint: 4096,
        diskGbHint: 20,
      });
      await completeAttempt(db, {
        attemptId: attempt1.id,
        status: "infra_error",
        failureKind: "runner_lost",
        failureMessage: "Lost communication with runner",
      });
      const attempt2 = await createAttempt(db, {
        buildId: build1.id,
        providerId: "cnb",
        runnerName: "cnb-large-7",
        externalRunId: "cnb-run-99",
        memoryMbHint: 8192,
        diskGbHint: 60,
      });
      await recordAttemptHeartbeat(db, { attemptId: attempt2.id });
      await completeAttempt(db, {
        attemptId: attempt2.id,
        status: "succeeded",
        exitCode: 0,
      });
      await onBuildTerminal(db, { buildId: build1.id, status: "succeeded" });
      await escalateResourceLedger(db, {
        projectId: project.id,
        attrPath: "packages.x86_64-linux.cli",
        system: "x86_64-linux",
        minMemoryMb: 8192,
        minDiskGb: 60,
        minTimeoutSec: 3600,
        lastFailureKind: "runner_lost",
      });
      await appendLogChunk(db, {
        buildId: build1.id,
        attemptId: attempt2.id,
        stream: "stdout",
        payload: "building '/nix/store/aaa-cli.drv'...\n",
      });
      await appendLogChunk(db, {
        buildId: build1.id,
        attemptId: attempt2.id,
        stream: "stderr",
        payload: "note: using cached dependency\n",
      });

      const eval2 = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "222222222222",
        flakeRef: "github:acme/widgets/222222222222",
      });
      // Ensure eval2 has a strictly newer created_at for deterministic pagination ordering
      await db.run("UPDATE evaluations SET created_at = ? WHERE id = ?", [
        eval1.evaluation.createdAt + 1000,
        eval2.evaluation.id,
      ]);
      const eval2Builds = await upsertBuildPlan(db, {
        evaluationId: eval2.evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.x86_64-linux.cli",
            system: "x86_64-linux",
            drvPath: "/nix/store/bbb-cli.drv",
            nixName: "cli-1.1",
            outputs: [{ name: "out", outPath: "/nix/store/bbb-cli-out" }],
          },
        ],
      });
      const build2 = eval2Builds[0]!;
      await createAttempt(db, {
        buildId: build2.id,
        providerId: "cnb",
        runnerName: "cnb-active-1",
      });
      await createAttempt(db, {
        buildId: build2.id,
        providerId: "codemagic",
        runnerName: "codemagic-fallback-2",
      });

      const locksByCommit = new Map<string, FlakeLock>([
        ["111111111111", makeLock("rev11111111")],
        ["222222222222", makeLock("rev22222222")],
      ]);
      const app = createHydraRoutes({
        db,
        loadFlakeLock: async (evaluation: Evaluation) =>
          locksByCommit.get(evaluation.commitSha) ?? null,
      });

      const projectRes = await app.request("/project/acme%2Fwidgets", {
        headers: { accept: "application/json" },
      });
      expect(projectRes.status).toBe(200);
      const parsedProject = v.parse(hydraProjectSchema, await projectRes.json());
      expect(parsedProject.name).toBe("acme/widgets");
      expect(parsedProject.owner).toBe("acme");
      expect(parsedProject.jobsets).toEqual(["main"]);

      const jobsetRes = await app.request("/jobset/acme%2Fwidgets/main?format=json");
      expect(jobsetRes.status).toBe(200);
      const parsedJobset = v.parse(hydraJobsetSchema, await jobsetRes.json());
      expect(parsedJobset.name).toBe("main");
      expect(parsedJobset.nrevals).toBe(2);
      expect(parsedJobset.nrsucceeded).toBe(1);
      expect(parsedJobset.nrscheduled).toBe(1);

      const evalsPage1Res = await app.request(
        "/jobset/acme%2Fwidgets/main/evals?limit=1&format=json",
      );
      expect(evalsPage1Res.status).toBe(200);
      const evalsPage1 = v.parse(hydraEvalListSchema, await evalsPage1Res.json());
      expect(evalsPage1.evals).toHaveLength(1);
      expect(evalsPage1.evals[0]?.id).toBe(toHydraNumericId(eval2.evaluation.id));
      expect(evalsPage1.evals[0]?.builds).toEqual([toHydraNumericId(build2.id)]);
      expect(evalsPage1.next).toBeDefined();

      const evalsPage2Res = await app.request(`${evalsPage1.next!}&format=json`);
      expect(evalsPage2Res.status).toBe(200);
      const evalsPage2 = v.parse(hydraEvalListSchema, await evalsPage2Res.json());
      expect(evalsPage2.evals).toHaveLength(1);
      expect(evalsPage2.evals[0]?.id).toBe(toHydraNumericId(eval1.evaluation.id));
      expect(evalsPage2.next).toBeUndefined();

      const badLimit = await app.request("/jobset/acme%2Fwidgets/main/evals?limit=0&format=json");
      expect(badLimit.status).toBe(400);

      const badCursor = await app.request(
        "/jobset/acme%2Fwidgets/main/evals?cursor=invalid&format=json",
      );
      expect(badCursor.status).toBe(400);

      const eval1Json = (await (
        await app.request(`/eval/${eval1.evaluation.id}?format=json`)
      ).json()) as Record<string, unknown>;
      expect(eval1Json.flakeLockDiff).toBeNull();

      const evalJsonRes = await app.request(`/eval/${eval2.evaluation.id}?format=json`);
      expect(evalJsonRes.status).toBe(200);
      const evalBody = (await evalJsonRes.json()) as Record<string, unknown>;
      const parsedEval = v.parse(hydraEvalSchema, evalBody);
      expect(parsedEval.jobsetevalinputs.nixpkgs?.revision).toBe("rev22222222");
      expect((evalBody.flakeLockDiff as { updated: unknown[] }).updated).toHaveLength(1);

      const evalHtmlRes = await app.request(`/eval/${eval2.evaluation.id}`);
      const evalHtml = await evalHtmlRes.text();
      expect(evalHtml).toContain("flake.lock input changes");
      expect(evalHtml).toContain("rev11111111");
      expect(evalHtml).toContain("rev22222222");

      const buildJsonRes = await app.request(`/build/${build1.id}?format=json`);
      expect(buildJsonRes.status).toBe(200);
      const parsedBuild = v.parse(hydraBuildSchema, await buildJsonRes.json());
      expect(parsedBuild.drvpath).toBe("/nix/store/aaa-cli.drv");
      expect(parsedBuild.buildstatus).toBe(0);
      expect(parsedBuild.finished).toBe(1);
      expect(parsedBuild.buildoutputs.out?.path).toBe("/nix/store/aaa-cli-out");
      expect(parsedBuild.buildoutputs.dev?.path).toBe("/nix/store/aaa-cli-dev");

      const buildHtmlRes = await app.request(`/build/${build1.id}`);
      const buildHtml = await buildHtmlRes.text();
      expect(buildHtml).toContain("Attempt #1");
      expect(buildHtml).toContain("Attempt #2");
      expect(buildHtml).toContain("Cross-cloud fallback");
      expect(buildHtml).toContain("Runner lost");
      expect(buildHtml).toContain("github-actions");
      expect(buildHtml).toContain("cnb");
      expect(buildHtml).toContain("8192 MB");
      expect(buildHtml).toContain("60 GB");
      expect(buildHtml).toContain("building &#39;/nix/store/aaa-cli.drv&#39;...");

      const latestJson = await app.request(
        "/job/acme%2Fwidgets/main/packages.x86_64-linux.cli/latest",
        { headers: { accept: "application/json" } },
      );
      expect(latestJson.status).toBe(200);
      expect(v.parse(hydraBuildSchema, await latestJson.json()).drvpath).toBe(
        "/nix/store/bbb-cli.drv",
      );

      const latestHtml = await app.request(
        "/job/acme%2Fwidgets/main/packages.x86_64-linux.cli/latest",
        { headers: { accept: "text/html" } },
      );
      expect(latestHtml.status).toBe(302);
      expect(latestHtml.headers.get("location")).toBe(`/build/${build2.id}`);

      const latestFinishedJson = await app.request(
        "/job/acme%2Fwidgets/main/packages.x86_64-linux.cli/latest-finished?format=json",
      );
      expect(latestFinishedJson.status).toBe(200);
      expect(v.parse(hydraBuildSchema, await latestFinishedJson.json()).drvpath).toBe(
        "/nix/store/aaa-cli.drv",
      );

      const dashHtml = await (await app.request("/")).text();
      expect(dashHtml).toContain("Active build attempts");
      expect(dashHtml).toContain("Fallback");
      expect(dashHtml).toContain("codemagic-fallback-2");
    } finally {
      db.close();
    }
  });

  it("maps aborted_infra timeout attempts to Hydra buildstatus 7 and others to 3", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const project = await upsertProject(db, {
        slug: "acme/timeouts",
        displayName: "Timeouts",
        forge: "github",
        repoUrl: "https://github.com/acme/timeouts",
      });
      const jobset = await upsertJobset(db, { projectId: project.id, name: "main" });
      const eval1 = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "timeout-sha",
      });
      const builds = await upsertBuildPlan(db, {
        evaluationId: eval1.evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.x86_64-linux.slow",
            system: "x86_64-linux",
            drvPath: "/nix/store/slow.drv",
            nixName: "slow-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/slow-out" }],
          },
          {
            attrPath: "packages.x86_64-linux.lost",
            system: "x86_64-linux",
            drvPath: "/nix/store/lost.drv",
            nixName: "lost-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/lost-out" }],
          },
        ],
      });
      const slow = builds.find((b) => b.attrPath.endsWith(".slow"))!;
      const lost = builds.find((b) => b.attrPath.endsWith(".lost"))!;
      const slowAttempt = await createAttempt(db, { buildId: slow.id, providerId: "cnb" });
      await completeAttempt(db, {
        attemptId: slowAttempt.id,
        status: "infra_error",
        failureKind: "execution_timeout",
      });
      await onBuildTerminal(db, { buildId: slow.id, status: "aborted_infra" });
      const lostAttempt = await createAttempt(db, { buildId: lost.id, providerId: "codemagic" });
      await completeAttempt(db, {
        attemptId: lostAttempt.id,
        status: "infra_error",
        failureKind: "runner_lost",
      });
      await onBuildTerminal(db, { buildId: lost.id, status: "aborted_infra" });

      const app = createHydraRoutes({ db });
      const slowJson = v.parse(
        hydraBuildSchema,
        await (await app.request(`/build/${slow.id}?format=json`)).json(),
      );
      const lostJson = v.parse(
        hydraBuildSchema,
        await (await app.request(`/build/${lost.id}?format=json`)).json(),
      );
      expect(slowJson.buildstatus).toBe(7);
      expect(lostJson.buildstatus).toBe(3);
    } finally {
      db.close();
    }
  });

  it("escapes XSS payloads in project names, attr paths, error messages, log chunks, and javascript URLs", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const evilProjectName = `<script>alert("proj")</script>`;
      const evilAttr = `packages.x86_64-linux.<img src=x onerror=alert("attr")>`;
      const evilLog = `<svg onload=alert("log")></svg>\n`;
      const evilFailure = `<script>alert("fail")</script>`;

      const project = await upsertProject(db, {
        slug: "evil-org/repo",
        displayName: evilProjectName,
        description: `<b>desc</b>`,
        forge: "github",
        repoUrl: "javascript:alert(1)",
      });
      const jobset = await upsertJobset(db, {
        projectId: project.id,
        name: "main",
      });
      const eval1 = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "deadbeef",
      });
      const builds = await upsertBuildPlan(db, {
        evaluationId: eval1.evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: evilAttr,
            system: "x86_64-linux",
            drvPath: "/nix/store/evil.drv",
            nixName: "evil-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/evil-out" }],
          },
        ],
      });
      const build = builds[0]!;
      const attempt = await createAttempt(db, {
        buildId: build.id,
        providerId: "github-actions",
      });
      await completeAttempt(db, {
        attemptId: attempt.id,
        status: "build_error",
        failureKind: "drv_failed",
        failureMessage: evilFailure,
      });
      await appendLogChunk(db, {
        buildId: build.id,
        attemptId: attempt.id,
        payload: evilLog,
      });

      const app = createHydraRoutes({ db });

      const dashHtml = await (await app.request("/")).text();
      expect(dashHtml).not.toContain(evilProjectName);
      expect(dashHtml).toContain("&lt;script&gt;alert(&quot;proj&quot;)&lt;/script&gt;");

      const projHtml = await (await app.request("/project/evil-org%2Frepo")).text();
      expect(projHtml).not.toContain(`href="javascript:`);
      expect(projHtml).not.toContain("<b>desc</b>");
      expect(projHtml).toContain("&lt;b&gt;desc&lt;/b&gt;");

      const buildHtml = await (await app.request(`/build/${build.id}`)).text();
      expect(buildHtml).not.toContain("<img src=x");
      expect(buildHtml).not.toContain("<svg onload=");
      expect(buildHtml).not.toContain(evilFailure);
      expect(buildHtml).toContain("&lt;img src=x onerror=alert(&quot;attr&quot;)&gt;");
      expect(buildHtml).toContain("&lt;svg onload=alert(&quot;log&quot;)&gt;&lt;/svg&gt;");
      expect(buildHtml).toContain("&lt;script&gt;alert(&quot;fail&quot;)&lt;/script&gt;");
    } finally {
      db.close();
    }
  });

  it("hides private projects from dashboard, project, jobset, eval, build, and latest routes", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const priv = await upsertProject(db, {
        slug: "acme/secret",
        displayName: "Secret",
        forge: "github",
        repoUrl: "https://github.com/acme/secret",
        visibility: "private",
      });
      const jobset = await upsertJobset(db, { projectId: priv.id, name: "main", branch: "main" });
      const evaluation = await findOrCreateEvaluation(db, {
        projectId: priv.id,
        jobsetId: jobset.id,
        commitSha: "secret-sha",
      });
      const [build] = await upsertBuildPlan(db, {
        evaluationId: evaluation.evaluation.id,
        projectId: priv.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.secret",
            system: "x86_64-linux",
            drvPath: "/nix/store/secret.drv",
            nixName: "secret",
            outputs: [{ name: "out", outPath: "/nix/store/secret-out" }],
          },
        ],
      });
      await appendLogChunk(db, { buildId: build!.id, payload: "TOP_SECRET_TOKEN" });

      const app = createHydraRoutes({ db });
      const dashHtml = await (await app.request("/")).text();
      expect(dashHtml).not.toContain("acme/secret");
      expect(dashHtml).not.toContain(evaluation.evaluation.id);
      expect((await app.request("/project/acme%2Fsecret")).status).toBe(404);
      expect((await app.request("/jobset/acme%2Fsecret/main")).status).toBe(404);
      expect((await app.request("/jobset/acme%2Fsecret/main/evals")).status).toBe(404);
      expect((await app.request(`/eval/${evaluation.evaluation.id}`)).status).toBe(404);
      expect((await app.request(`/build/${build!.id}`)).status).toBe(404);
      expect((await app.request("/job/acme%2Fsecret/main/packages.secret/latest")).status).toBe(
        404,
      );
      expect(
        (await app.request("/job/acme%2Fsecret/main/packages.secret/latest-finished")).status,
      ).toBe(404);
    } finally {
      db.close();
    }
  });
});
