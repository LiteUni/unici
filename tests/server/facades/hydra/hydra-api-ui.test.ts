import * as v from "valibot";
import { describe, expect, it, vi } from "vitest";
import { createNodeSqliteDatabase, runMigrations } from "../../../../src/server/db/node-sqlite.ts";
import {
  addEvalBinding,
  appendLogChunk,
  completeAttempt,
  createAttempt,
  findOrCreateEvaluation,
  onBuildTerminal,
  setEvaluationFlakeLock,
  upsertBuildPlan,
  upsertJobset,
  upsertProject,
} from "../../../../src/server/db/repository.ts";
import {
  toHydraBuild,
  toHydraEval,
  type FlakeLock,
} from "../../../../src/server/facades/hydra/diff.ts";
import { createHydraRoutes } from "../../../../src/server/facades/hydra/hydra.ts";
import {
  listEvaluationsForJobsetPaginated,
  loadDashboardData,
  loadJobsetMatrix,
  loadProjectEvaluations,
} from "../../../../src/server/facades/hydra/queries.ts";
import {
  hydraBuildSchema,
  hydraEvalSchema,
  hydraJobsetSchema,
} from "../../../../src/shared/protocol.ts";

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
        },
      },
    },
  };
}

describe("hydra numeric IDs, REST APIs, and list query safety", () => {
  it("prefers persisted hydra_id values over FNV hashes and resolves numeric IDs bidirectionally", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const project = await upsertProject(db, {
        slug: "acme/num",
        displayName: "Num",
        forge: "github",
        repoUrl: "https://github.com/acme/num",
      });
      const jobset = await upsertJobset(db, { projectId: project.id, name: "main" });
      const ev = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "aaaa1111bbbb",
      });
      const [build] = await upsertBuildPlan(db, {
        evaluationId: ev.evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.x86_64-linux.app",
            system: "x86_64-linux",
            drvPath: "/nix/store/app.drv",
            nixName: "app-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/app-out" }],
          },
        ],
      });
      await db.run("UPDATE evaluations SET hydra_id = ? WHERE id = ?", [424242, ev.evaluation.id]);
      await db.run("UPDATE builds SET hydra_id = ? WHERE id = ?", [919191, build!.id]);
      await appendLogChunk(db, { buildId: build!.id, payload: "numeric log line\n" });

      const app = createHydraRoutes({ db });

      const evalJson = (await (await app.request("/eval/424242?format=json")).json()) as Record<
        string,
        unknown
      >;
      const parsedEval = v.parse(hydraEvalSchema, evalJson);
      expect(parsedEval.id).toBe(424242);
      expect(parsedEval.builds).toEqual([919191]);
      expect(evalJson.evaluationId).toBe(ev.evaluation.id);

      const buildJson = v.parse(
        hydraBuildSchema,
        await (await app.request("/build/919191?format=json")).json(),
      );
      expect(buildJson.id).toBe(919191);
      expect(buildJson.jobsetevals).toEqual([424242]);

      expect(await (await app.request("/build/919191/log")).text()).toBe("numeric log line\n");
      expect(await (await app.request("/build/919191/log/raw")).text()).toBe("numeric log line\n");
      expect(await (await app.request("/build/919191/nixlog/1")).text()).toBe("numeric log line\n");

      expect((await app.request("/eval/999999999?format=json")).status).toBe(404);
      expect((await app.request("/build/999999999?format=json")).status).toBe(404);

      expect(
        toHydraEval(
          { ...ev.evaluation, hydraId: 77 },
          [{ id: build!.id, isCached: false, hydraId: 88 }],
          null,
        ),
      ).toMatchObject({ id: 77, builds: [88] });
      expect(toHydraBuild({ ...build!, hydraId: 88 }, project, jobset, [], 77)).toMatchObject({
        id: 88,
        jobsetevals: [77],
      });

      // Simulate collision to verify 409 Conflict instead of silent wrong row or 500
      const ev2 = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "cccc2222dddd",
      });
      await db.run("UPDATE evaluations SET hydra_id = ? WHERE id = ?", [424242, ev2.evaluation.id]);
      expect((await app.request("/eval/424242?format=json")).status).toBe(409);

      const [build2] = await upsertBuildPlan(db, {
        evaluationId: ev2.evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.x86_64-linux.app2",
            system: "x86_64-linux",
            drvPath: "/nix/store/app2.drv",
            nixName: "app2-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/app2-out" }],
          },
        ],
      });
      await db.run("UPDATE builds SET hydra_id = ? WHERE id = ?", [919191, build2!.id]);
      expect((await app.request("/build/919191?format=json")).status).toBe(409);
      expect((await app.request("/build/919191/log/raw")).status).toBe(409);
    } finally {
      db.close();
    }
  });

  it("streams UTF-8 log chunks intact across boundaries and blocks private logs", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const pub = await upsertProject(db, {
        slug: "acme/logs",
        displayName: "Logs",
        forge: "github",
        repoUrl: "https://github.com/acme/logs",
      });
      const priv = await upsertProject(db, {
        slug: "acme/priv",
        displayName: "Priv",
        forge: "github",
        repoUrl: "https://github.com/acme/priv",
        visibility: "private",
      });
      const pubJobset = await upsertJobset(db, { projectId: pub.id, name: "main" });
      const privJobset = await upsertJobset(db, { projectId: priv.id, name: "main" });
      const pubEval = await findOrCreateEvaluation(db, {
        projectId: pub.id,
        jobsetId: pubJobset.id,
        commitSha: "log-sha",
      });
      const privEval = await findOrCreateEvaluation(db, {
        projectId: priv.id,
        jobsetId: privJobset.id,
        commitSha: "priv-sha",
      });
      const [pubBuild, emptyBuild] = await upsertBuildPlan(db, {
        evaluationId: pubEval.evaluation.id,
        projectId: pub.id,
        jobsetId: pubJobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.log",
            system: "x86_64-linux",
            drvPath: "/nix/store/log.drv",
            nixName: "log-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/log-out" }],
          },
          {
            attrPath: "packages.empty",
            system: "x86_64-linux",
            drvPath: "/nix/store/empty.drv",
            nixName: "empty-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/empty-out" }],
          },
        ],
      });
      const [privBuild] = await upsertBuildPlan(db, {
        evaluationId: privEval.evaluation.id,
        projectId: priv.id,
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

      const fullText = "ok ✓ done\n";
      const bytes = new TextEncoder().encode(fullText);
      // Split right inside the 3-byte UTF-8 checkmark sequence
      const splitIndex = bytes.indexOf(0xe2) + 1;
      await appendLogChunk(db, { buildId: pubBuild!.id, payload: bytes.subarray(0, splitIndex) });
      await appendLogChunk(db, { buildId: pubBuild!.id, payload: bytes.subarray(splitIndex) });
      await appendLogChunk(db, { buildId: privBuild!.id, payload: "SECRET_LOG" });

      const app = createHydraRoutes({ db });
      const rawRes = await app.request(`/build/${pubBuild!.id}/log/raw`);
      expect(rawRes.status).toBe(200);
      expect(rawRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await rawRes.text()).toBe(fullText);

      const nixlogRes = await app.request(`/build/${pubBuild!.id}/nixlog/3`);
      expect(nixlogRes.status).toBe(200);
      expect(await nixlogRes.text()).toBe(fullText);

      const emptyRes = await app.request(`/build/${emptyBuild!.id}/log`);
      expect(emptyRes.status).toBe(200);
      expect(await emptyRes.text()).toBe("");

      expect((await app.request(`/build/${privBuild!.id}/log`)).status).toBe(404);
      expect((await app.request(`/build/${privBuild!.id}/log/raw`)).status).toBe(404);
      expect((await app.request(`/build/${privBuild!.id}/nixlog/1`)).status).toBe(404);
    } finally {
      db.close();
    }
  });

  it("serves /api/jobsets, /api/latestbuilds, and accessible XML-escaped SVG shields", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const project = await upsertProject(db, {
        slug: "acme/api",
        displayName: "API",
        forge: "github",
        repoUrl: "https://github.com/acme/api",
      });
      const priv = await upsertProject(db, {
        slug: "acme/hidden",
        displayName: "Hidden",
        forge: "github",
        repoUrl: "https://github.com/acme/hidden",
        visibility: "private",
      });
      const main = await upsertJobset(db, { projectId: project.id, name: "main", branch: "main" });
      await upsertJobset(db, { projectId: project.id, name: "empty" });
      const privJobset = await upsertJobset(db, { projectId: priv.id, name: "main" });

      const ev1 = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: main.id,
        commitSha: "11111111aaaa",
      });
      await db.run("UPDATE evaluations SET status = 'succeeded' WHERE id = ?", [ev1.evaluation.id]);
      const evilJob = `packages.<script>&"'`;
      const apiBuilds = await upsertBuildPlan(db, {
        evaluationId: ev1.evaluation.id,
        projectId: project.id,
        jobsetId: main.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.pass",
            system: "x86_64-linux",
            drvPath: "/nix/store/pass.drv",
            nixName: "pass-1",
            outputs: [{ name: "out", outPath: "/nix/store/pass-out" }],
          },
          {
            attrPath: "packages.fail",
            system: "aarch64-linux",
            drvPath: "/nix/store/fail.drv",
            nixName: "fail-1",
            outputs: [{ name: "out", outPath: "/nix/store/fail-out" }],
          },
          {
            attrPath: evilJob,
            system: "x86_64-linux",
            drvPath: "/nix/store/evil-job.drv",
            nixName: "evil-1",
            outputs: [{ name: "out", outPath: "/nix/store/evil-job-out" }],
          },
        ],
      });
      const bPass = apiBuilds.find((b) => b.attrPath === "packages.pass")!;
      const bFail = apiBuilds.find((b) => b.attrPath === "packages.fail")!;
      const bRun = apiBuilds.find((b) => b.attrPath === evilJob)!;
      await onBuildTerminal(db, { buildId: bPass.id, status: "succeeded", finishedAt: 1000 });
      const att = await createAttempt(db, { buildId: bFail.id, providerId: "cnb" });
      await completeAttempt(db, {
        attemptId: att.id,
        status: "build_error",
        failureKind: "drv_failed",
      });
      await onBuildTerminal(db, { buildId: bFail.id, status: "failed_build", finishedAt: 2000 });
      await db.run("UPDATE builds SET status = 'running' WHERE id = ?", [bRun.id]);

      const privEval = await findOrCreateEvaluation(db, {
        projectId: priv.id,
        jobsetId: privJobset.id,
        commitSha: "priv1",
      });
      const [privBuild] = await upsertBuildPlan(db, {
        evaluationId: privEval.evaluation.id,
        projectId: priv.id,
        jobsetId: privJobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.pass",
            system: "x86_64-linux",
            drvPath: "/nix/store/priv-pass.drv",
            nixName: "priv-pass",
            outputs: [{ name: "out", outPath: "/nix/store/priv-pass-out" }],
          },
        ],
      });
      await onBuildTerminal(db, { buildId: privBuild!.id, status: "succeeded", finishedAt: 3000 });

      const app = createHydraRoutes({ db });

      expect((await app.request("/api/jobsets")).status).toBe(400);
      expect((await app.request("/api/jobsets?project=acme%2Fhidden")).status).toBe(404);
      const jobsetsRes = await app.request("/api/jobsets?project=acme%2Fapi");
      expect(jobsetsRes.status).toBe(200);
      const jobsets = v.parse(v.array(hydraJobsetSchema), await jobsetsRes.json());
      expect(jobsets.map((j) => j.name)).toEqual(["empty", "main"]);
      const mainSummary = jobsets.find((j) => j.name === "main")!;
      expect(mainSummary.nrevals).toBe(1);
      expect(mainSummary.nrsucceeded).toBe(1);
      expect(mainSummary.nrfailed).toBe(1);
      expect(mainSummary.nrscheduled).toBe(1);

      expect((await app.request("/api/latestbuilds?nr=0")).status).toBe(400);
      expect((await app.request("/api/latestbuilds?nr=abc")).status).toBe(400);
      const allLatest = v.parse(
        v.array(hydraBuildSchema),
        await (await app.request("/api/latestbuilds?nr=10")).json(),
      );
      expect(allLatest.map((b) => b.job)).toEqual(["packages.fail", "packages.pass"]);

      const filteredLatest = v.parse(
        v.array(hydraBuildSchema),
        await (
          await app.request(
            "/api/latestbuilds?nr=1&project=acme%2Fapi&jobset=main&job=packages.pass&system=x86_64-linux",
          )
        ).json(),
      );
      expect(filteredLatest).toHaveLength(1);
      expect(filteredLatest[0]?.job).toBe("packages.pass");

      const passShield = await app.request("/job/acme%2Fapi/main/packages.pass/shield");
      expect(passShield.status).toBe(200);
      expect(passShield.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
      expect(passShield.headers.get("cache-control")).toBe("no-cache");
      const passSvg = await passShield.text();
      expect(passSvg).toContain(`role="img"`);
      expect(passSvg).toContain("passing");
      expect(passSvg).toContain("#15803d");

      const failSvg = await (await app.request("/job/acme%2Fapi/main/packages.fail/shield")).text();
      expect(failSvg).toContain("failing");
      expect(failSvg).toContain("#b91c1c");

      const runSvg = await (
        await app.request(`/job/acme%2Fapi/main/${encodeURIComponent(evilJob)}/shield`)
      ).text();
      expect(runSvg).toContain("running");
      expect(runSvg).toContain("#1d4ed8");
      expect(runSvg).not.toContain("<script>");
      expect(runSvg).toContain("&lt;script&gt;&amp;&quot;&#39;");

      const unknownSvg = await (
        await app.request("/job/acme%2Fapi/main/packages.missing/shield")
      ).text();
      expect(unknownSvg).toContain("unknown");
      expect(unknownSvg).toContain("#475569");

      const jobsetFailSvg = await (await app.request("/jobset/acme%2Fapi/main/shield")).text();
      expect(jobsetFailSvg).toContain("failing");

      const jobsetUnknownSvg = await (await app.request("/jobset/acme%2Fapi/empty/shield")).text();
      expect(jobsetUnknownSvg).toContain("unknown");

      expect((await app.request("/jobset/acme%2Fhidden/main/shield")).status).toBe(404);
      expect((await app.request("/job/acme%2Fhidden/main/packages.pass/shield")).status).toBe(404);
    } finally {
      db.close();
    }
  });

  it("excludes flake_lock from list queries and prefers stored flakeLock on /eval/:id", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const project = await upsertProject(db, {
        slug: "acme/lock",
        displayName: "Lock",
        forge: "github",
        repoUrl: "https://github.com/acme/lock",
      });
      const jobset = await upsertJobset(db, { projectId: project.id, name: "main" });
      const ev1 = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "lock-1",
      });
      await setEvaluationFlakeLock(db, ev1.evaluation.id, JSON.stringify(makeLock("1111aaaa2222")));
      const ev2 = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "lock-2",
      });
      await db.run("UPDATE evaluations SET created_at = ? WHERE id = ?", [
        ev1.evaluation.createdAt + 1000,
        ev2.evaluation.id,
      ]);
      await setEvaluationFlakeLock(db, ev2.evaluation.id, JSON.stringify(makeLock("3333bbbb4444")));

      const dash = await loadDashboardData(db);
      expect(dash.recentEvaluations[0]?.evaluation.flakeLock).toBeUndefined();
      const projEvals = await loadProjectEvaluations(db, project.id, 10);
      expect(projEvals[0]?.evaluation.flakeLock).toBeUndefined();
      const paginated = await listEvaluationsForJobsetPaginated(db, {
        jobsetId: jobset.id,
        limit: 10,
        cursor: null,
      });
      expect(paginated.items[0]?.evaluation.flakeLock).toBeUndefined();
      const matrix = await loadJobsetMatrix(db, { jobsetId: jobset.id });
      expect(matrix.evaluations[0]?.flakeLock).toBeUndefined();

      const loadFlakeLock = vi.fn(async () => makeLock("fallback9999"));
      const app = createHydraRoutes({ db, loadFlakeLock });
      const storedJson = (await (
        await app.request(`/eval/${ev2.evaluation.id}?format=json`)
      ).json()) as Record<string, unknown>;
      expect(loadFlakeLock).not.toHaveBeenCalled();
      const parsedEval = v.parse(hydraEvalSchema, storedJson);
      expect(parsedEval.jobsetevalinputs.nixpkgs?.revision).toBe("3333bbbb4444");
      expect((storedJson.flakeLockDiff as { updated: unknown[] }).updated).toHaveLength(1);

      // Clearing ev2's stored lock falls back to loadFlakeLock only for ev2
      await setEvaluationFlakeLock(db, ev2.evaluation.id, null);
      const fallbackJson = (await (
        await app.request(`/eval/${ev2.evaluation.id}?format=json`)
      ).json()) as Record<string, unknown>;
      expect(loadFlakeLock).toHaveBeenCalledTimes(1);
      expect(v.parse(hydraEvalSchema, fallbackJson).jobsetevalinputs.nixpkgs?.revision).toBe(
        "fallback9999",
      );
    } finally {
      db.close();
    }
  });
});

describe("hydra web UI upgrades", () => {
  it("renders jobset jobs matrix with tabs, filters, accessible tiles, and bounded truncation", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const project = await upsertProject(db, {
        slug: "acme/matrix",
        displayName: "Matrix",
        forge: "github",
        repoUrl: "https://github.com/acme/matrix",
      });
      const jobset = await upsertJobset(db, { projectId: project.id, name: "main" });
      const emptyJobset = await upsertJobset(db, { projectId: project.id, name: "empty" });
      const ev1 = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "aaaa11111111",
      });
      const ev2 = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "bbbb22222222",
      });
      await db.run("UPDATE evaluations SET created_at = ? WHERE id = ?", [
        ev1.evaluation.createdAt + 1000,
        ev2.evaluation.id,
      ]);

      const b1 = await upsertBuildPlan(db, {
        evaluationId: ev1.evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.cli",
            system: "x86_64-linux",
            drvPath: "/nix/store/cli-1.drv",
            nixName: "cli-1",
            outputs: [{ name: "out", outPath: "/nix/store/cli-1-out" }],
          },
          {
            attrPath: "packages.web",
            system: "aarch64-linux",
            drvPath: "/nix/store/web-1.drv",
            nixName: "web-1",
            isCached: true,
            outputs: [{ name: "out", outPath: "/nix/store/web-1-out" }],
          },
        ],
      });
      await onBuildTerminal(db, {
        buildId: b1.find((b) => b.attrPath === "packages.cli")!.id,
        status: "succeeded",
      });

      const b2 = await upsertBuildPlan(db, {
        evaluationId: ev2.evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.cli",
            system: "x86_64-linux",
            drvPath: "/nix/store/cli-2.drv",
            nixName: "cli-2",
            outputs: [{ name: "out", outPath: "/nix/store/cli-2-out" }],
          },
          {
            attrPath: "packages.web",
            system: "aarch64-linux",
            drvPath: "/nix/store/web-2.drv",
            nixName: "web-2",
            isCached: true,
            outputs: [{ name: "out", outPath: "/nix/store/web-2-out" }],
          },
          {
            attrPath: "packages.worker",
            system: "x86_64-linux",
            drvPath: "/nix/store/worker-2.drv",
            nixName: "worker-2",
            outputs: [{ name: "out", outPath: "/nix/store/worker-2-out" }],
          },
          {
            attrPath: "packages.stopped",
            system: "x86_64-linux",
            drvPath: "/nix/store/stopped-2.drv",
            nixName: "stopped-2",
            outputs: [{ name: "out", outPath: "/nix/store/stopped-2-out" }],
          },
        ],
      });
      await onBuildTerminal(db, {
        buildId: b2.find((b) => b.attrPath === "packages.cli")!.id,
        status: "failed_build",
      });
      await db.run("UPDATE builds SET status = 'running' WHERE id = ?", [
        b2.find((b) => b.attrPath === "packages.worker")!.id,
      ]);
      await onBuildTerminal(db, {
        buildId: b2.find((b) => b.attrPath === "packages.stopped")!.id,
        status: "cancelled",
      });

      const truncatedMatrix = await loadJobsetMatrix(db, { jobsetId: jobset.id, rowLimit: 2 });
      expect(truncatedMatrix.truncated).toBe(true);
      expect(truncatedMatrix.rows).toHaveLength(2);
      expect(truncatedMatrix.totalMatchedRows).toBe(4);

      const app = createHydraRoutes({ db });
      const defaultHtml = await (await app.request("/jobset/acme%2Fmatrix/main")).text();
      expect(defaultHtml).toContain("Jobs matrix");
      expect(defaultHtml).toContain("matrix-wrap");
      expect(defaultHtml).toContain("matrix-sticky-col");
      expect(defaultHtml).toContain("✓");
      expect(defaultHtml).toContain("●");
      expect(defaultHtml).toContain("✕");
      expect(defaultHtml).toContain("…");
      expect(defaultHtml).toContain("⊘");
      expect(defaultHtml).toContain("bbbb222");
      expect(defaultHtml).toContain("/job/acme%2Fmatrix/main/packages.cli?system=x86_64-linux");

      const emptyDefaultHtml = await (
        await app.request(`/jobset/acme%2Fmatrix/${emptyJobset.name}`)
      ).text();
      expect(emptyDefaultHtml).toContain("Recent evaluations");

      const evalsTabHtml = await (await app.request("/jobset/acme%2Fmatrix/main?tab=evals")).text();
      expect(evalsTabHtml).toContain("Recent evaluations");
      expect(evalsTabHtml).not.toContain("matrix-wrap");

      const failingHtml = await (
        await app.request("/jobset/acme%2Fmatrix/main?tab=jobs&status=failing")
      ).text();
      expect(failingHtml).toContain("packages.cli");
      expect(failingHtml).not.toContain("packages.web");

      const changedHtml = await (
        await app.request("/jobset/acme%2Fmatrix/main?tab=jobs&status=changed")
      ).text();
      expect(changedHtml).toContain("packages.cli");
      expect(changedHtml).not.toContain("packages.web");

      const uncachedHtml = await (
        await app.request("/jobset/acme%2Fmatrix/main?tab=jobs&status=uncached")
      ).text();
      expect(uncachedHtml).toContain("packages.cli");
      expect(uncachedHtml).not.toContain("packages.web");

      const filteredHtml = await (
        await app.request("/jobset/acme%2Fmatrix/main?tab=jobs&q=web&system=aarch64-linux")
      ).text();
      expect(filteredHtml).toContain("packages.web");
      expect(filteredHtml).not.toContain("packages.cli");

      const wildcardHtml = await (
        await app.request("/jobset/acme%2Fmatrix/main?tab=jobs&q=%25")
      ).text();
      expect(wildcardHtml).toContain("No jobs match the active filters.");
    } finally {
      db.close();
    }
  });

  it("renders single-job history page in HTML and JSON with system pills and reproduction command", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const project = await upsertProject(db, {
        slug: "acme/hist",
        displayName: "Hist",
        forge: "github",
        repoUrl: "https://github.com/acme/hist",
      });
      const jobset = await upsertJobset(db, {
        projectId: project.id,
        name: "main",
        flakeRef: "github:acme/hist",
      });
      const ev = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "feedbeef1234",
        flakeRef: "github:acme/hist/feedbeef1234",
      });
      const builds = await upsertBuildPlan(db, {
        evaluationId: ev.evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.cli",
            system: "x86_64-linux",
            drvPath: "/nix/store/cli-x86.drv",
            nixName: "cli-1.0",
            outputs: [
              {
                name: "out",
                outPath: "/nix/store/cli-x86-out",
                narHash: "sha256-x86",
                narSize: 4096,
              },
            ],
          },
          {
            attrPath: "packages.cli",
            system: "aarch64-linux",
            drvPath: "/nix/store/cli-arm.drv",
            nixName: "cli-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/cli-arm-out" }],
          },
        ],
      });
      await onBuildTerminal(db, {
        buildId: builds.find((b) => b.system === "x86_64-linux")!.id,
        status: "succeeded",
      });

      const app = createHydraRoutes({ db });
      const jsonRes = await app.request(
        "/job/acme%2Fhist/main/packages.cli?system=x86_64-linux&format=json",
      );
      expect(jsonRes.status).toBe(200);
      const body = (await jsonRes.json()) as {
        project: string;
        jobset: string;
        job: string;
        latest: unknown;
        history: unknown[];
      };
      expect(body.project).toBe("acme/hist");
      expect(body.jobset).toBe("main");
      expect(body.job).toBe("packages.cli");
      expect(v.parse(hydraBuildSchema, body.latest).system).toBe("x86_64-linux");
      expect(body.history).toHaveLength(1);

      const html = await (await app.request("/job/acme%2Fhist/main/packages.cli")).text();
      expect(html).toContain("All systems");
      expect(html).toContain("aarch64-linux");
      expect(html).toContain("x86_64-linux");
      expect(html).toContain("Latest build");
      expect(html).toContain("Latest finished");
      expect(html).toContain("Raw log");
      expect(html).toContain("Badge SVG");
      expect(html).toContain("nix build &#39;github:acme/hist/feedbeef1234#packages.cli&#39;");
      expect(html).toContain("/nix/store/cli-arm-out");
      const x86Html = await (
        await app.request("/job/acme%2Fhist/main/packages.cli?system=x86_64-linux")
      ).text();
      expect(x86Html).toContain("/nix/store/cli-x86-out");
      expect((await app.request("/job/acme%2Fhist/main/packages.missing")).status).toBe(404);
    } finally {
      db.close();
    }
  });

  it("renders eval filters, system breakdown, binding links, build reproduction, ?logs=all, and auto-refresh meta tags", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const project = await upsertProject(db, {
        slug: "acme/ui",
        displayName: "UI",
        forge: "github",
        repoUrl: "https://github.com/acme/ui",
      });
      const jobset = await upsertJobset(db, { projectId: project.id, name: "main" });
      const ev = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "cafebabe0000",
        flakeRef: "github:acme/ui/cafebabe0000",
      });
      await addEvalBinding(db, {
        evaluationId: ev.evaluation.id,
        platform: "github",
        repoFullName: "acme/ui",
        workflowRunId: "123456",
        prNumber: 42,
      });
      await addEvalBinding(db, {
        evaluationId: ev.evaluation.id,
        platform: "tangled",
        repoDid: "did:plc:abc123",
        pipelineId: "pipe-99",
        externalRef: "javascript:alert(1)",
      });
      const uiBuilds = await upsertBuildPlan(db, {
        evaluationId: ev.evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "packages.running",
            system: "x86_64-linux",
            drvPath: "/nix/store/running.drv",
            nixName: "running-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/running-out" }],
          },
          {
            attrPath: "packages.done",
            system: "aarch64-darwin",
            drvPath: "/nix/store/done.drv",
            nixName: "done-1.0",
            outputs: [
              {
                name: "out",
                outPath: "/nix/store/done-out",
                narHash: "sha256-done",
                narSize: 2048,
              },
            ],
          },
        ],
      });
      const runningBuild = uiBuilds.find((b) => b.attrPath === "packages.running")!;
      const doneBuild = uiBuilds.find((b) => b.attrPath === "packages.done")!;
      await onBuildTerminal(db, { buildId: doneBuild.id, status: "succeeded" });
      for (let i = 1; i <= 5; i += 1) {
        await appendLogChunk(db, { buildId: doneBuild.id, payload: `chunk-${i}\n` });
      }

      const app = createHydraRoutes({ db, logChunkLimit: 2 });

      const pendingEvalHtml = await (await app.request(`/eval/${ev.evaluation.id}`)).text();
      expect(pendingEvalHtml).toContain(`<meta http-equiv="refresh" content="5" />`);
      expect(pendingEvalHtml).toContain("x86_64-linux");
      expect(pendingEvalHtml).toContain("aarch64-darwin");
      expect(pendingEvalHtml).toContain("https://github.com/acme/ui/actions/runs/123456");
      expect(pendingEvalHtml).toContain("https://github.com/acme/ui/pull/42");
      expect(pendingEvalHtml).toContain("did:plc:abc123");
      expect(pendingEvalHtml).toContain("pipe-99");
      expect(pendingEvalHtml).not.toContain(`href="javascript:`);
      expect(pendingEvalHtml).not.toContain("style=");
      expect(pendingEvalHtml).not.toContain("<script");

      const filteredEvalHtml = await (
        await app.request(`/eval/${ev.evaluation.id}?system=aarch64-darwin&q=done`)
      ).text();
      expect(filteredEvalHtml).toContain("packages.done");
      expect(filteredEvalHtml).not.toContain("packages.running");

      await db.run("UPDATE evaluations SET status = 'succeeded' WHERE id = ?", [ev.evaluation.id]);
      const finishedEvalHtml = await (await app.request(`/eval/${ev.evaluation.id}`)).text();
      expect(finishedEvalHtml).not.toContain(`http-equiv="refresh"`);

      const runningBuildHtml = await (await app.request(`/build/${runningBuild!.id}`)).text();
      expect(runningBuildHtml).toContain(`<meta http-equiv="refresh" content="5" />`);
      const runningExpandedHtml = await (
        await app.request(`/build/${runningBuild!.id}?logs=all`)
      ).text();
      expect(runningExpandedHtml).not.toContain(`http-equiv="refresh"`);

      const truncatedBuildHtml = await (await app.request(`/build/${doneBuild!.id}`)).text();
      expect(truncatedBuildHtml).not.toContain(`http-equiv="refresh"`);
      expect(truncatedBuildHtml).toContain("Outputs &amp; Reproduction");
      expect(truncatedBuildHtml).toContain("nix path-info -rsSh &#39;/nix/store/done-out&#39;");
      expect(truncatedBuildHtml).toContain(
        "nix build &#39;github:acme/ui/cafebabe0000#packages.done&#39;",
      );
      expect(truncatedBuildHtml).toContain("?logs=all");
      expect(truncatedBuildHtml).toContain(`/build/${doneBuild!.id}/log/raw`);
      expect(truncatedBuildHtml).toContain("chunk-1");
      expect(truncatedBuildHtml).toContain("chunk-2");
      expect(truncatedBuildHtml).not.toContain("chunk-5");

      const fullBuildHtml = await (await app.request(`/build/${doneBuild!.id}?logs=all`)).text();
      expect(fullBuildHtml).toContain("chunk-5");
      expect(fullBuildHtml).toContain("Showing all 5 chunks");
    } finally {
      db.close();
    }
  });
});
