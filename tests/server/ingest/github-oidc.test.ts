import { describe, expect, it } from "vitest";
import { createFirnCache } from "../../../packages/server/src/caches/firn.ts";
import { loadServerConfig } from "../../../packages/server/src/config/config.ts";
import { signClaimToken } from "../../../packages/server/src/crypto/hmac.ts";
import { clearJwksCache } from "../../../packages/server/src/crypto/jwt.ts";
import {
  createNodeSqliteDatabase,
  runMigrations,
} from "../../../packages/server/src/db/node-sqlite.ts";
import {
  addEvalBinding,
  createAttempt,
  findOrCreateEvaluation,
  getBuildById,
  listAttemptsForBuild,
  readLogChunks,
  upsertBuildPlan,
  upsertJobset,
  upsertProject,
} from "../../../packages/server/src/db/repository.ts";
import { createGithubIngestRoutes } from "../../../packages/server/src/ingest/github-oidc.ts";
import type { ComputeProvider } from "../../../packages/server/src/providers/provider.ts";
import {
  decodeUtf8,
  encodeBase64Url,
  encodeJsonBase64Url,
  encodeUtf8,
} from "../../../packages/shared/src/encoding/encoding.ts";
import type { SpindleLogFrame } from "../../../packages/shared/src/index.ts";

async function createTestOidcSigner() {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const publicJwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "oidc-key-1",
    use: "sig",
    alg: "RS256",
  };
  async function sign(claims: Record<string, unknown>): Promise<string> {
    const header = encodeJsonBase64Url({ alg: "RS256", typ: "JWT", kid: "oidc-key-1" });
    const nowSec = Math.floor(Date.now() / 1000);
    const payload = encodeJsonBase64Url({
      iss: "https://token.actions.githubusercontent.com",
      aud: "https://ci.example.com",
      iat: nowSec - 10,
      exp: nowSec + 300,
      ...claims,
    });
    const sig = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      encodeUtf8(`${header}.${payload}`),
    );
    return `${header}.${payload}.${encodeBase64Url(new Uint8Array(sig))}`;
  }
  const jwksFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
  return { sign, jwksFetch };
}

describe("github OIDC ingest and claim-token routes", () => {
  it("handles plan, events, complete, and PR trustTier clamping", async () => {
    clearJwksCache();
    const { sign, jwksFetch } = await createTestOidcSigner();
    const db = createNodeSqliteDatabase(":memory:");
    await runMigrations(db);
    await upsertProject(db, {
      slug: "acme/widgets",
      displayName: "Widgets",
      forge: "github",
      repoUrl: "https://github.com/acme/widgets",
      defaultBranch: "main",
    });

    const frames: Array<{ channel: string; frame: SpindleLogFrame }> = [];
    const dispatchedIds: string[] = [];
    const fallbackProvider: ComputeProvider = {
      id: "cloud-1",
      kind: "cnb",
      trustTier: ["trusted_only", "ephemeral_sandboxed"],
      capabilities: {
        systems: ["x86_64-linux"],
        maxMemoryMb: 32_768,
        maxDiskGb: 100,
        maxTimeoutSec: 3600,
        priority: 10,
      },
      async dispatch(req) {
        dispatchedIds.push(req.attemptId);
        return { externalRunId: "ext-1" };
      },
      async cancel() {},
    };
    const config = loadServerConfig({
      UNICI_PUBLIC_BASE_URL: "https://ci.example.com",
      UNICI_CLAIM_SECRET: "claim-secret-1",
    });
    const app = createGithubIngestRoutes({
      db,
      config,
      fetchImpl: jwksFetch,
      providers: [fallbackProvider],
      caches: [
        createFirnCache({
          id: "firn",
          baseUrl: "https://cache.example.com",
          manualPushToken: "main-only-token",
        }),
      ],
      onLogFrame(channel, frame) {
        frames.push({ channel, frame });
      },
    });

    const wrongRepoToken = await sign({
      repository: "evil/repo",
      repository_id: "999999",
      run_id: "1001",
      run_attempt: "1",
      sha: "sha-1",
      ref: "refs/heads/main",
    });
    const denied = await app.request("/api/v1/ingest/plan", {
      method: "POST",
      headers: {
        authorization: `Bearer ${wrongRepoToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        projectSlug: "acme/widgets",
        jobsetName: "main",
        commitSha: "sha-1",
        builds: [],
      }),
    });
    expect(denied.status).toBe(403);

    const prToken = await sign({
      repository: "acme/widgets",
      repository_id: "123456",
      run_id: "4001",
      run_attempt: "1",
      sha: "sha-pr-12",
      event_name: "pull_request",
      ref: "refs/pull/12/merge",
    });
    const planResp = await app.request("/api/v1/ingest/plan", {
      method: "POST",
      headers: {
        authorization: `Bearer ${prToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        projectSlug: "acme/widgets",
        jobsetName: "pr-12",
        commitSha: "sha-pr-12",
        gitRef: "refs/pull/12/merge",
        trustTier: "trusted_only",
        binding: { platform: "github", prNumber: 12, repoFullName: "acme/widgets" },
        builds: [
          {
            attrPath: "packages.app",
            system: "x86_64-linux",
            drvPath: "/nix/store/app.drv",
            nixName: "app",
            outputs: [
              { name: "out", outPath: "/nix/store/app-out" },
              { name: "dev", outPath: "/nix/store/app-dev" },
            ],
          },
          {
            attrPath: "packages.check",
            system: "x86_64-linux",
            drvPath: "/nix/store/check.drv",
            nixName: "check",
            dependsOnDrvPaths: ["/nix/store/app.drv"],
            outputs: [{ name: "out", outPath: "/nix/store/check-out" }],
          },
          {
            attrPath: "packages.oom",
            system: "x86_64-linux",
            drvPath: "/nix/store/oom.drv",
            nixName: "oom",
            outputs: [{ name: "out", outPath: "/nix/store/oom-out" }],
          },
        ],
      }),
    });
    expect(planResp.status).toBe(201);
    const planData = (await planResp.json()) as {
      evaluationId: string;
      evaluation: { id: string; trustTier: string };
      builds: Array<{ id: string; attrPath: string; status: string; outputs: unknown[] }>;
    };
    expect(planData.evaluationId).toBe(planData.evaluation.id);
    expect(planData.evaluation.trustTier).toBe("ephemeral_sandboxed");
    const appBuild = planData.builds.find((b) => b.attrPath === "packages.app")!;
    const checkBuild = planData.builds.find((b) => b.attrPath === "packages.check")!;
    const oomBuild = planData.builds.find((b) => b.attrPath === "packages.oom")!;
    expect(appBuild.outputs).toHaveLength(2);
    expect(checkBuild.status).toBe("blocked");

    // Append > 64KB chunk with UTF-8 characters and mark build succeeded to unblock dependent
    const bigLog = "é".repeat(40_000);
    const eventsResp = await app.request("/api/v1/ingest/events", {
      method: "POST",
      headers: {
        authorization: `Bearer ${prToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        evaluationId: planData.evaluation.id,
        events: [
          { buildId: appBuild.id, chunk: bigLog, stream: "stdout" },
          { buildId: appBuild.id, status: "succeeded" },
        ],
      }),
    });
    expect(eventsResp.status).toBe(200);
    const eventsData = (await eventsResp.json()) as { unblockedBuildIds: string[] };
    expect(eventsData.unblockedBuildIds).toEqual([checkBuild.id]);
    const chunks = await readLogChunks(db, { buildId: appBuild.id });
    expect(chunks.length).toBe(2);
    expect(frames.length).toBe(2);

    // drv_failed marks build terminal and never triggers fallback (even on subsequent complete calls)
    const drvFailResp = await app.request("/api/v1/ingest/complete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${prToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        evaluationId: planData.evaluation.id,
        buildId: checkBuild.id,
        status: "failed",
        failureKind: "drv_failed",
      }),
    });
    expect(drvFailResp.status).toBe(200);
    const drvFailData = (await drvFailResp.json()) as { dispatchedFallback: boolean };
    expect(drvFailData.dispatchedFallback).toBe(false);
    expect(dispatchedIds).toHaveLength(0);

    // Replaying complete with oom on an already-terminal build does not dispatch fallback
    const terminalReplayResp = await app.request("/api/v1/ingest/complete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${prToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        evaluationId: planData.evaluation.id,
        buildId: checkBuild.id,
        status: "failed",
        logTail: "builder for /nix/store/check.drv failed due to signal 9",
      }),
    });
    expect(
      ((await terminalReplayResp.json()) as { dispatchedFallback: boolean }).dispatchedFallback,
    ).toBe(false);

    // oom on a non-terminal build triggers fallback dispatch
    const oomResp = await app.request("/api/v1/ingest/complete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${prToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        evaluationId: planData.evaluation.id,
        buildId: oomBuild.id,
        status: "failed",
        logTail: "builder for /nix/store/oom.drv failed due to signal 9",
      }),
    });
    expect(oomResp.status).toBe(200);
    const oomData = (await oomResp.json()) as {
      dispatchedFallback: boolean;
      fallbackAttemptId: string;
    };
    expect(oomData.dispatchedFallback).toBe(true);
    expect(dispatchedIds).toEqual([oomData.fallbackAttemptId]);

    // Claim token lifecycle: PR claim never receives firn main write credentials
    const claimToken = await signClaimToken({
      attemptId: oomData.fallbackAttemptId,
      exp: Math.floor(Date.now() / 1000) + 600,
      secret: "claim-secret-1",
    });
    const claimResp = await app.request("/api/v1/attempts/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: claimToken, runnerName: "cnb-1" }),
    });
    expect(claimResp.status).toBe(200);
    const claimData = (await claimResp.json()) as {
      substituters: string[];
      writeCredentials?: unknown[];
    };
    expect(claimData.substituters).toEqual([
      "https://cache.example.com/pr/acme/widgets/12",
      "https://cache.example.com",
    ]);
    expect(claimData.writeCredentials).toBeUndefined();

    // Duplicate claim of a running attempt is rejected so credentials are never reissued
    const replayClaimResp = await app.request("/api/v1/attempts/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: claimToken, runnerName: "cnb-replay" }),
    });
    expect(replayClaimResp.status).toBe(409);

    const hbResp = await app.request("/api/v1/attempts/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: claimToken,
        logChunk: "attempt-1 line",
        memoryMbUsed: 9000,
      }),
    });
    expect(hbResp.status).toBe(200);

    // Infra error triggers Attempt #2 without emitting premature EOF
    frames.length = 0;
    const retryComplete = await app.request("/api/v1/attempts/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: claimToken,
        status: "infra_error",
        failureKind: "runner_lost",
      }),
    });
    expect(retryComplete.status).toBe(200);
    const retryData = (await retryComplete.json()) as {
      dispatchedFallback: boolean;
      fallbackAttemptId: string;
    };
    expect(retryData.dispatchedFallback).toBe(true);
    expect(frames.some((f) => f.frame.type === "control" && f.frame.state === "eof")).toBe(false);

    const attempt2Token = await signClaimToken({
      attemptId: retryData.fallbackAttemptId,
      exp: Math.floor(Date.now() / 1000) + 600,
      secret: "claim-secret-1",
    });
    const finalResp = await app.request("/api/v1/attempts/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: attempt2Token,
        status: "succeeded",
        outputs: [{ name: "out", outPath: "/nix/store/check-out-2" }],
      }),
    });
    expect(finalResp.status).toBe(200);
    expect(frames.some((f) => f.frame.type === "control" && f.frame.state === "eof")).toBe(true);
    const refreshedBuild = await getBuildById(db, oomBuild.id);
    expect(refreshedBuild?.status).toBe("succeeded");
    const attempts = await listAttemptsForBuild(db, oomBuild.id);
    expect(attempts).toHaveLength(2);
  });

  it("auto-registers allowlisted owners fail-closed as private, rejects disabled and unlisted repos, and supports parallel job builds", async () => {
    clearJwksCache();
    const { sign, jwksFetch } = await createTestOidcSigner();
    const db = createNodeSqliteDatabase(":memory:");
    await runMigrations(db);
    await upsertProject(db, {
      slug: "myorg/disabled-repo",
      displayName: "myorg/disabled-repo",
      forge: "github",
      repoUrl: "https://github.com/myorg/disabled-repo",
      enabled: false,
    });
    const config = loadServerConfig({
      UNICI_PUBLIC_BASE_URL: "https://ci.example.com",
      UNICI_ALLOWED_OWNERS: "MyOrg",
    });
    const app = createGithubIngestRoutes({ db, config, fetchImpl: jwksFetch });

    const unlistedToken = await sign({
      repository: "OtherOrg/secret",
      repository_id: "1",
      run_id: "10",
      run_attempt: "1",
      sha: "sha-1",
      ref: "refs/heads/main",
    });
    expect(
      (
        await app.request("/api/v1/ingest/plan", {
          method: "POST",
          headers: { authorization: `Bearer ${unlistedToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            projectSlug: "OtherOrg/secret",
            jobsetName: "main",
            commitSha: "sha-1",
            builds: [],
          }),
        })
      ).status,
    ).toBe(403);

    const disabledToken = await sign({
      repository: "MyOrg/disabled-repo",
      repository_id: "2",
      run_id: "11",
      run_attempt: "1",
      sha: "sha-2",
      ref: "refs/heads/main",
    });
    expect(
      (
        await app.request("/api/v1/ingest/plan", {
          method: "POST",
          headers: { authorization: `Bearer ${disabledToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            projectSlug: "MyOrg/disabled-repo",
            jobsetName: "main",
            commitSha: "sha-2",
            builds: [],
          }),
        })
      ).status,
    ).toBe(403);

    const allowedToken = await sign({
      repository: "MyOrg/NewRepo",
      repository_id: "3",
      run_id: "12",
      run_attempt: "1",
      sha: "sha-3",
      ref: "refs/heads/main",
    });
    const planA = await app.request("/api/v1/ingest/plan", {
      method: "POST",
      headers: { authorization: `Bearer ${allowedToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        projectSlug: "MyOrg/NewRepo",
        jobsetName: "main",
        commitSha: "sha-3",
        builds: [
          {
            attrPath: "job-a",
            system: "x86_64-linux",
            drvPath: "job:gha:12:1:job-a",
            nixName: "job-a",
            outputs: [],
          },
        ],
      }),
    });
    expect(planA.status).toBe(201);
    const dataA = (await planA.json()) as { evaluationId: string; builds: Array<{ id: string }> };
    const stored = await db.first<{ slug: string; visibility: string }>(
      "SELECT slug, visibility FROM projects WHERE slug = 'myorg/newrepo'",
    );
    expect(stored).toEqual({ slug: "myorg/newrepo", visibility: "private" });

    const planB = await app.request("/api/v1/ingest/plan", {
      method: "POST",
      headers: { authorization: `Bearer ${allowedToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        projectSlug: "MyOrg/NewRepo",
        jobsetName: "main",
        commitSha: "sha-3",
        builds: [
          {
            attrPath: "job-b",
            system: "x86_64-linux",
            drvPath: "job:gha:12:1:job-b",
            nixName: "job-b",
            outputs: [],
          },
        ],
      }),
    });
    const dataB = (await planB.json()) as {
      evaluationId: string;
      builds: Array<{ id: string; attrPath: string }>;
    };
    expect(dataB.evaluationId).toBe(dataA.evaluationId);
    const jobAId = dataA.builds[0]!.id;
    const jobBId = dataB.builds.find((b) => b.attrPath === "job-b")!.id;

    // Completing job A while job B is still queued keeps the evaluation running
    await app.request("/api/v1/ingest/events", {
      method: "POST",
      headers: { authorization: `Bearer ${allowedToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        evaluationId: dataA.evaluationId,
        events: [{ buildId: jobAId, status: "succeeded" }],
      }),
    });
    const completeA = (await (
      await app.request("/api/v1/ingest/complete", {
        method: "POST",
        headers: { authorization: `Bearer ${allowedToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          evaluationId: dataA.evaluationId,
          buildId: jobAId,
          status: "succeeded",
        }),
      })
    ).json()) as { evaluation: { status: string } };
    expect(completeA.evaluation.status).toBe("running");

    // Completing job B finishes the evaluation
    await app.request("/api/v1/ingest/events", {
      method: "POST",
      headers: { authorization: `Bearer ${allowedToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        evaluationId: dataA.evaluationId,
        events: [{ buildId: jobBId, status: "failed_build" }],
      }),
    });
    const completeB = (await (
      await app.request("/api/v1/ingest/complete", {
        method: "POST",
        headers: { authorization: `Bearer ${allowedToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          evaluationId: dataA.evaluationId,
          buildId: jobBId,
          status: "failed",
        }),
      })
    ).json()) as { evaluation: { status: string } };
    expect(completeB.evaluation.status).toBe("failed");

    // Late job registering onto a terminal evaluation reopens it atomically to running
    const latePlan = (await (
      await app.request("/api/v1/ingest/plan", {
        method: "POST",
        headers: { authorization: `Bearer ${allowedToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          projectSlug: "MyOrg/NewRepo",
          jobsetName: "main",
          commitSha: "sha-3",
          builds: [
            {
              attrPath: "job-c",
              system: "x86_64-linux",
              drvPath: "job:gha:12:1:job-c",
              nixName: "job-c",
              outputs: [],
            },
          ],
        }),
      })
    ).json()) as { evaluation: { status: string; finishedAt: number | null } };
    expect(latePlan.evaluation.status).toBe("running");
    expect(latePlan.evaluation.finishedAt).toBeNull();
  });

  it("rejects claims for cancelled or superseded builds without returning writeCredentials", async () => {
    clearJwksCache();
    const { jwksFetch } = await createTestOidcSigner();
    const db = createNodeSqliteDatabase(":memory:");
    await runMigrations(db);
    const project = await upsertProject(db, {
      slug: "acme/claim-guard",
      displayName: "acme/claim-guard",
      forge: "github",
      repoUrl: "https://github.com/acme/claim-guard",
    });
    const jobset = await upsertJobset(db, { projectId: project.id, name: "main" });
    const { evaluation } = await findOrCreateEvaluation(db, {
      projectId: project.id,
      jobsetId: jobset.id,
      commitSha: "sha-guard",
    });
    const [build] = await upsertBuildPlan(db, {
      evaluationId: evaluation.id,
      projectId: project.id,
      jobsetId: jobset.id,
      trustTier: "trusted_only",
      builds: [
        {
          attrPath: "app",
          system: "x86_64-linux",
          drvPath: "/nix/store/app.drv",
          nixName: "app",
          outputs: [],
        },
      ],
    });
    const staleAttempt = await createAttempt(db, { buildId: build!.id, providerId: "p1" });
    await db.run("UPDATE builds SET status = 'cancelled' WHERE id = ?", [build!.id]);
    const config = loadServerConfig({
      UNICI_PUBLIC_BASE_URL: "https://ci.example.com",
      UNICI_CLAIM_SECRET: "claim-guard-secret",
    });
    const app = createGithubIngestRoutes({ db, config, fetchImpl: jwksFetch });
    const token = await signClaimToken({
      attemptId: staleAttempt.id,
      exp: Math.floor(Date.now() / 1000) + 600,
      secret: "claim-guard-secret",
    });
    const cancelledRes = await app.request("/api/v1/attempts/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    expect(cancelledRes.status).toBe(409);
  });

  it("clamps pull_request_target to ephemeral_sandboxed and checks all GitHub bindings for prNumber", async () => {
    clearJwksCache();
    const { sign, jwksFetch } = await createTestOidcSigner();
    const db = createNodeSqliteDatabase(":memory:");
    await runMigrations(db);
    const project = await upsertProject(db, {
      slug: "acme/widgets",
      displayName: "Widgets",
      forge: "github",
      repoUrl: "https://github.com/acme/widgets",
      defaultBranch: "main",
    });
    const config = loadServerConfig({
      UNICI_PUBLIC_BASE_URL: "https://ci.example.com",
      UNICI_CLAIM_SECRET: "claim-secret-2",
    });
    const app = createGithubIngestRoutes({
      db,
      config,
      fetchImpl: jwksFetch,
      caches: [
        createFirnCache({
          id: "firn",
          baseUrl: "https://cache.example.com",
          manualPushToken: "main-only-token",
        }),
      ],
    });

    const prTargetToken = await sign({
      repository: "acme/widgets",
      repository_id: "123456",
      run_id: "4002",
      run_attempt: "1",
      sha: "sha-pr-target",
      event_name: "pull_request_target",
      ref: "refs/heads/main",
      ref_protected: "true",
    });
    const prTargetResp = await app.request("/api/v1/ingest/plan", {
      method: "POST",
      headers: {
        authorization: `Bearer ${prTargetToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        projectSlug: "acme/widgets",
        jobsetName: "main",
        commitSha: "sha-pr-target",
        gitRef: "refs/heads/main",
        trustTier: "trusted_only",
        builds: [],
      }),
    });
    expect(prTargetResp.status).toBe(201);
    const prTargetData = (await prTargetResp.json()) as {
      evaluationId: string;
      evaluation: { trustTier: string };
    };
    expect(prTargetData.evaluationId).toBeTruthy();
    expect(prTargetData.evaluation.trustTier).toBe("ephemeral_sandboxed");

    // Non-PR binding followed by a PR binding on a trusted_only eval must still stay read-only
    const jobset = await upsertJobset(db, { projectId: project.id, name: "main", branch: "main" });
    const { evaluation } = await findOrCreateEvaluation(db, {
      projectId: project.id,
      jobsetId: jobset.id,
      commitSha: "sha-mixed-bindings",
      gitRef: "refs/heads/main",
      trustTier: "trusted_only",
    });
    await addEvalBinding(db, {
      evaluationId: evaluation.id,
      platform: "github",
      repoFullName: "acme/widgets",
      prNumber: null,
    });
    await addEvalBinding(db, {
      evaluationId: evaluation.id,
      platform: "github",
      repoFullName: "acme/widgets",
      prNumber: 77,
    });
    const [build] = await upsertBuildPlan(db, {
      evaluationId: evaluation.id,
      projectId: project.id,
      jobsetId: jobset.id,
      trustTier: "trusted_only",
      builds: [
        {
          attrPath: "packages.app",
          system: "x86_64-linux",
          drvPath: "/nix/store/mixed.drv",
          nixName: "mixed",
          outputs: [{ name: "out", outPath: "/nix/store/mixed-out" }],
        },
      ],
    });
    const attempt = await createAttempt(db, { buildId: build!.id });
    const claimToken = await signClaimToken({
      attemptId: attempt.id,
      exp: Math.floor(Date.now() / 1000) + 600,
      secret: "claim-secret-2",
    });
    const claimResp = await app.request("/api/v1/attempts/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: claimToken }),
    });
    expect(claimResp.status).toBe(200);
    const claimData = (await claimResp.json()) as {
      substituters: string[];
      writeCredentials?: unknown[];
    };
    expect(claimData.substituters).toEqual([
      "https://cache.example.com/pr/acme/widgets/77",
      "https://cache.example.com",
    ]);
    expect(claimData.writeCredentials).toBeUndefined();
  });

  it("binds evaluations to OIDC run claims and blocks cross-run mutation, spoofed bindings, and stale attempt statuses", async () => {
    clearJwksCache();
    const { sign, jwksFetch } = await createTestOidcSigner();
    const db = createNodeSqliteDatabase(":memory:");
    await runMigrations(db);
    await upsertProject(db, {
      slug: "acme/widgets",
      displayName: "Widgets",
      forge: "github",
      repoUrl: "https://github.com/acme/widgets",
      defaultBranch: "main",
    });
    const config = loadServerConfig({
      UNICI_PUBLIC_BASE_URL: "https://ci.example.com",
      UNICI_CLAIM_SECRET: "claim-secret-3",
    });
    const app = createGithubIngestRoutes({ db, config, fetchImpl: jwksFetch });

    // Missing required run_id / sha claims are rejected
    const incompleteToken = await sign({ repository: "acme/widgets", ref: "refs/heads/main" });
    const incompleteResp = await app.request("/api/v1/ingest/plan", {
      method: "POST",
      headers: {
        authorization: `Bearer ${incompleteToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        projectSlug: "acme/widgets",
        jobsetName: "main",
        commitSha: "sha-main-1",
        builds: [],
      }),
    });
    expect(incompleteResp.status).toBe(403);

    const mainToken = await sign({
      repository: "acme/widgets",
      repository_id: "123",
      run_id: "5001",
      run_attempt: "1",
      sha: "sha-main-1",
      event_name: "push",
      ref: "refs/heads/main",
      ref_protected: "true",
    });
    const mismatchShaResp = await app.request("/api/v1/ingest/plan", {
      method: "POST",
      headers: {
        authorization: `Bearer ${mainToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        projectSlug: "acme/widgets",
        jobsetName: "main",
        commitSha: "sha-other",
        builds: [],
      }),
    });
    expect(mismatchShaResp.status).toBe(403);

    const planResp = await app.request("/api/v1/ingest/plan", {
      method: "POST",
      headers: {
        authorization: `Bearer ${mainToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        projectSlug: "acme/widgets",
        jobsetName: "main",
        commitSha: "sha-main-1",
        binding: {
          platform: "github",
          repoFullName: "victim/other-repo",
          installationId: "99999",
          workflowRunId: "1111",
        },
        builds: [
          {
            attrPath: "packages.app",
            system: "x86_64-linux",
            drvPath: "/nix/store/bind.drv",
            nixName: "bind",
            outputs: [{ name: "out", outPath: "/nix/store/bind-out" }],
          },
        ],
      }),
    });
    expect(planResp.status).toBe(201);
    const planData = (await planResp.json()) as {
      evaluationId: string;
      builds: Array<{ id: string }>;
    };
    const storedBinding = await db.first<{
      repo_full_name: string | null;
      installation_id: string | null;
      workflow_run_id: string | null;
    }>(
      "SELECT repo_full_name, installation_id, workflow_run_id FROM eval_bindings WHERE evaluation_id = ?",
      [planData.evaluationId],
    );
    expect(storedBinding).toEqual({
      repo_full_name: "acme/widgets",
      installation_id: null,
      workflow_run_id: "5001",
    });

    // Fork PR token for the same repository cannot mutate the main-branch evaluation
    const forkToken = await sign({
      repository: "acme/widgets",
      repository_id: "123",
      run_id: "9999",
      run_attempt: "1",
      sha: "sha-fork",
      event_name: "pull_request",
      ref: "refs/pull/99/merge",
    });
    const crossEvents = await app.request("/api/v1/ingest/events", {
      method: "POST",
      headers: {
        authorization: `Bearer ${forkToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        evaluationId: planData.evaluationId,
        events: [{ buildId: planData.builds[0]!.id, status: "cancelled" }],
      }),
    });
    expect(crossEvents.status).toBe(403);

    const crossComplete = await app.request("/api/v1/ingest/complete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${forkToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        evaluationId: planData.evaluationId,
        status: "cancelled",
      }),
    });
    expect(crossComplete.status).toBe(403);

    // Status event without matching current attemptId is rejected once an attempt is active
    await createAttempt(db, { buildId: planData.builds[0]!.id });
    const staleStatus = await app.request("/api/v1/ingest/events", {
      method: "POST",
      headers: {
        authorization: `Bearer ${mainToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        evaluationId: planData.evaluationId,
        events: [{ buildId: planData.builds[0]!.id, status: "succeeded" }],
      }),
    });
    expect(staleStatus.status).toBe(403);

    // Oversized event chunk (> 256 KiB) is rejected
    const oversizedChunk = await app.request("/api/v1/ingest/events", {
      method: "POST",
      headers: {
        authorization: `Bearer ${mainToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        evaluationId: planData.evaluationId,
        events: [{ buildId: planData.builds[0]!.id, chunk: "a".repeat(256 * 1024 + 1) }],
      }),
    });
    expect(oversizedChunk.status).toBe(400);
  });

  it("allocates separate evaluations for distinct workflow runs and re-run attempts on the same commit", async () => {
    clearJwksCache();
    const { sign, jwksFetch } = await createTestOidcSigner();
    const db = createNodeSqliteDatabase(":memory:");
    await runMigrations(db);
    await upsertProject(db, {
      slug: "acme/widgets",
      displayName: "Widgets",
      forge: "github",
      repoUrl: "https://github.com/acme/widgets",
      defaultBranch: "main",
    });
    const config = loadServerConfig({
      UNICI_PUBLIC_BASE_URL: "https://ci.example.com",
    });
    const app = createGithubIngestRoutes({ db, config, fetchImpl: jwksFetch });

    const run1Attempt1 = await sign({
      repository: "acme/widgets",
      repository_id: "123",
      run_id: "5001",
      run_attempt: "1",
      sha: "sha-shared",
      event_name: "push",
      ref: "refs/heads/main",
      ref_protected: "true",
    });
    const run2Attempt1 = await sign({
      repository: "acme/widgets",
      repository_id: "123",
      run_id: "5002",
      run_attempt: "1",
      sha: "sha-shared",
      event_name: "workflow_dispatch",
      ref: "refs/heads/main",
      ref_protected: "true",
    });
    const run1Attempt2 = await sign({
      repository: "acme/widgets",
      repository_id: "123",
      run_id: "5001",
      run_attempt: "2",
      sha: "sha-shared",
      event_name: "push",
      ref: "refs/heads/main",
      ref_protected: "true",
    });

    const postPlan = async (token: string, jobName: string) => {
      const resp = await app.request("/api/v1/ingest/plan", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          projectSlug: "acme/widgets",
          jobsetName: "main",
          commitSha: "sha-shared",
          builds: [
            {
              attrPath: jobName,
              system: "x86_64-linux",
              drvPath: `job:gha:${jobName}`,
              nixName: jobName,
              outputs: [],
            },
          ],
        }),
      });
      expect([200, 201]).toContain(resp.status);
      return (await resp.json()) as {
        evaluationId: string;
        created: boolean;
        evaluation: { runSeq: number };
      };
    };

    const plan1 = await postPlan(run1Attempt1, "tests");
    const plan2 = await postPlan(run2Attempt1, "build");
    const plan2Sibling = await postPlan(run2Attempt1, "lint");
    const plan3 = await postPlan(run1Attempt2, "tests-rerun");

    expect(plan1.evaluation.runSeq).toBe(1);
    expect(plan2.evaluation.runSeq).toBe(2);
    expect(plan2.evaluationId).not.toBe(plan1.evaluationId);
    expect(plan2Sibling.evaluationId).toBe(plan2.evaluationId);
    expect(plan3.evaluation.runSeq).toBe(3);
    expect(plan3.evaluationId).not.toBe(plan1.evaluationId);
    expect(plan3.evaluationId).not.toBe(plan2.evaluationId);

    const crossEvents = await app.request("/api/v1/ingest/events", {
      method: "POST",
      headers: {
        authorization: `Bearer ${run2Attempt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        evaluationId: plan1.evaluationId,
        events: [{ stream: "system", failureMessage: "cross-run" }],
      }),
    });
    expect(crossEvents.status).toBe(403);

    const crossComplete = await app.request("/api/v1/ingest/complete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${run2Attempt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        evaluationId: plan1.evaluationId,
        status: "cancelled",
      }),
    });
    expect(crossComplete.status).toBe(403);
  });

  it("populates hydra_id, persists flakeLock, confirms public master defaultBranch before trustTier, and supports expand-plan and attempts/events", async () => {
    clearJwksCache();
    const { sign, jwksFetch } = await createTestOidcSigner();
    const db = createNodeSqliteDatabase(":memory:");
    await runMigrations(db);
    const config = loadServerConfig({
      UNICI_PUBLIC_BASE_URL: "https://ci.example.com",
      UNICI_ALLOWED_OWNERS: "Acme",
      UNICI_CLAIM_SECRET: "expand-secret",
    });
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === "https://api.github.com/repos/Acme/MasterRepo") {
        expect(init?.redirect).toBe("manual");
        return Response.json({ default_branch: "master", private: false }, { status: 200 });
      }
      return jwksFetch(input, init);
    };
    const app = createGithubIngestRoutes({ db, config, fetchImpl });

    const masterToken = await sign({
      repository: "Acme/MasterRepo",
      repository_id: "777",
      repository_visibility: "public",
      run_id: "9001",
      run_attempt: "1",
      sha: "sha-master-1",
      event_name: "push",
      ref: "refs/heads/master",
    });
    const planResp = await app.request("/api/v1/ingest/plan", {
      method: "POST",
      headers: {
        authorization: `Bearer ${masterToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        projectSlug: "Acme/MasterRepo",
        jobsetName: "master",
        commitSha: "sha-master-1",
        gitRef: "refs/heads/master",
        flakeLock: '{"version":7}',
        defaultBranch: "evil-branch",
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "ci",
            system: "aarch64-darwin",
            drvPath: "fallback:gha:9001:10",
            nixName: "ci",
            outputs: [],
          },
        ],
      }),
    });
    expect(planResp.status).toBe(201);
    const planData = (await planResp.json()) as {
      evaluationId: string;
      evaluation: { trustTier: string; hydraId: number | null; flakeLock: string | null };
      builds: Array<{ id: string }>;
    };
    expect(planData.evaluation.trustTier).toBe("trusted_only");
    expect(typeof planData.evaluation.hydraId).toBe("number");
    expect(planData.evaluation.flakeLock).toBe('{"version":7}');

    const projRow = await db.first<{ default_branch: string; default_branch_confirmed: number }>(
      "SELECT default_branch, default_branch_confirmed FROM projects WHERE slug = 'acme/masterrepo'",
    );
    expect(projRow).toEqual({ default_branch: "master", default_branch_confirmed: 1 });

    // Create fallback attempt on synthetic placeholder, append a log chunk, then expand-plan
    const placeholderId = planData.builds[0]!.id;
    const attempt = await createAttempt(db, { buildId: placeholderId, providerId: "codemagic" });
    const claimToken = await signClaimToken({
      attemptId: attempt.id,
      exp: Math.floor(Date.now() / 1000) + 600,
      secret: "expand-secret",
    });
    const claimResp = await app.request("/api/v1/attempts/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: claimToken }),
    });
    expect(claimResp.status).toBe(200);
    const claimData = (await claimResp.json()) as {
      commitSha?: string;
      gitRef?: string | null;
      repoUrl?: string;
    };
    expect(claimData.commitSha).toBe("sha-master-1");
    expect(claimData.gitRef).toBe("refs/heads/master");
    expect(claimData.repoUrl).toBe("https://github.com/Acme/MasterRepo");

    // Seed log chunk on placeholder to verify FK-safe preservation during expand-plan
    await db.run(
      "INSERT INTO log_chunks (build_id, attempt_id, stream, encoding, payload, byte_length, created_at) VALUES (?, ?, 'stdout', 'plain', ?, ?, ?)",
      [placeholderId, attempt.id, new TextEncoder().encode("eval log"), 8, Date.now()],
    );

    const expandResp = await app.request("/api/v1/attempts/expand-plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: claimToken,
        flakeLock: '{"should":"not-overwrite"}',
        builds: [
          {
            attrPath: "checks.aarch64-darwin.cached",
            system: "aarch64-darwin",
            drvPath: "/nix/store/cached.drv",
            nixName: "cached",
            isCached: true,
            outputs: [{ name: "out", outPath: "/nix/store/cached-out" }],
          },
          {
            attrPath: "checks.aarch64-darwin.real",
            system: "aarch64-darwin",
            drvPath: "/nix/store/real.drv",
            nixName: "real",
            isCached: false,
            outputs: [{ name: "out", outPath: "/nix/store/real-out" }],
          },
        ],
      }),
    });
    expect(expandResp.status).toBe(200);
    const expandData = (await expandResp.json()) as {
      activeBuildId: string;
      builds: Array<{ id: string; drvPath: string; status: string }>;
    };
    expect(expandData.builds.some((b) => b.id === placeholderId)).toBe(false);
    const realBuild = expandData.builds.find((b) => b.drvPath === "/nix/store/real.drv")!;
    expect(expandData.activeBuildId).toBe(realBuild.id);
    expect(realBuild.status).toBe("running");
    expect((await readLogChunks(db, { buildId: realBuild.id })).length).toBe(1);
    const evalRow = await db.first<{ flake_lock: string | null }>(
      "SELECT flake_lock FROM evaluations WHERE id = ?",
      [planData.evaluationId],
    );
    expect(evalRow?.flake_lock).toBe('{"version":7}');

    // attempts/events streams logs, outputs, and status updates
    const eventsResp = await app.request("/api/v1/attempts/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: claimToken,
        events: [
          {
            drvPath: "/nix/store/real.drv",
            stream: "stderr",
            chunk: "compiling real\n",
            status: "succeeded",
            outputs: [{ name: "out", outPath: "/nix/store/real-out" }],
          },
        ],
      }),
    });
    expect(eventsResp.status).toBe(200);
    const refreshedReal = await getBuildById(db, realBuild.id);
    expect(refreshedReal?.status).toBe("succeeded");
    expect(refreshedReal?.outputs.map((o) => o.outPath)).toEqual(["/nix/store/real-out"]);
    expect((await readLogChunks(db, { buildId: realBuild.id })).length).toBe(2);

    // Pre-validation in /api/v1/ingest/events rejects batch with 403 before mutating earlier items
    const ingest403 = await app.request("/api/v1/ingest/events", {
      method: "POST",
      headers: {
        authorization: `Bearer ${masterToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        evaluationId: planData.evaluationId,
        events: [
          { drvPath: "/nix/store/cached.drv", chunk: "should-not-persist\n" },
          { drvPath: "/nix/store/real.drv", status: "failed_build" },
        ],
      }),
    });
    expect(ingest403.status).toBe(403);
    const cachedBuild = expandData.builds.find((b) => b.drvPath === "/nix/store/cached.drv")!;
    expect((await readLogChunks(db, { buildId: cachedBuild.id })).length).toBe(0);

    // Chunk/output-only /attempts/events without status cannot target another attempt's build
    const otherAttempt = await createAttempt(db, {
      buildId: cachedBuild.id,
      providerId: "codemagic",
    });
    const crossAttemptChunkResp = await app.request("/api/v1/attempts/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: claimToken,
        events: [
          {
            drvPath: "/nix/store/cached.drv",
            chunk: "spoofed-log\n",
            outputs: [{ name: "out", outPath: "/nix/store/spoofed-out" }],
          },
        ],
      }),
    });
    expect(crossAttemptChunkResp.status).toBe(403);
    expect((await readLogChunks(db, { buildId: cachedBuild.id })).length).toBe(0);
    expect(otherAttempt.id).toBeTruthy();

    // /ingest/complete without buildId preserves failed builds when status is succeeded
    await db.run("UPDATE builds SET status = 'failed_build' WHERE id = ?", [realBuild.id]);
    const overwriteAttempt = await app.request("/api/v1/ingest/complete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${masterToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        evaluationId: planData.evaluationId,
        status: "succeeded",
      }),
    });
    expect(overwriteAttempt.status).toBe(200);
    expect(
      ((await overwriteAttempt.json()) as { evaluation: { status: string } }).evaluation.status,
    ).toBe("failed");

    // /ingest/complete without buildId stays terminal 'failed' even when builds remain queued
    await db.run("UPDATE builds SET status = 'queued' WHERE id = ?", [realBuild.id]);
    const failedWhileQueued = await app.request("/api/v1/ingest/complete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${masterToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        evaluationId: planData.evaluationId,
        status: "failed",
        evalError: "coordinator failed early",
      }),
    });
    expect(failedWhileQueued.status).toBe(200);
    expect(
      ((await failedWhileQueued.json()) as { evaluation: { status: string } }).evaluation.status,
    ).toBe("failed");
  });

  it("attributes unattributed multi-derivation build log chunks to builds and emits eof when /ingest/complete transitions to terminal", async () => {
    clearJwksCache();
    const { sign, jwksFetch } = await createTestOidcSigner();
    const db = createNodeSqliteDatabase(":memory:");
    await runMigrations(db);
    const project = await upsertProject(db, {
      slug: "acme/multi",
      displayName: "acme/multi",
      forge: "github",
      repoUrl: "https://github.com/acme/multi",
      defaultBranch: "main",
    });
    await db.run("UPDATE projects SET default_branch_confirmed = 1 WHERE id = ?", [project.id]);
    const config = loadServerConfig({
      UNICI_PUBLIC_BASE_URL: "https://ci.example.com",
    });
    const frames: Array<{ evaluationId: string; frame: SpindleLogFrame }> = [];
    const app = createGithubIngestRoutes({
      db,
      config,
      fetchImpl: jwksFetch,
      onLogFrame: async (evaluationId, frame) => {
        frames.push({ evaluationId, frame });
      },
    });
    const token = await sign({
      repository: "acme/multi",
      repository_id: "99",
      run_id: "700",
      run_attempt: "1",
      sha: "c".repeat(40),
      ref: "refs/heads/main",
    });
    const planResp = await app.request("/api/v1/ingest/plan", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        projectSlug: "acme/multi",
        jobsetName: "main",
        commitSha: "c".repeat(40),
        builds: [
          {
            attrPath: "packages.x86_64-linux.alpha",
            system: "x86_64-linux",
            drvPath: "/nix/store/111-alpha-1.0.drv",
            nixName: "alpha-1.0",
            outputs: [{ name: "out", outPath: "/nix/store/111-alpha-1.0" }],
          },
          {
            attrPath: "packages.x86_64-linux.beta",
            system: "x86_64-linux",
            drvPath: "/nix/store/222-beta-2.0.drv",
            nixName: "beta-2.0",
            outputs: [{ name: "out", outPath: "/nix/store/222-beta-2.0" }],
          },
        ],
      }),
    });
    expect(planResp.status).toBe(201);
    const planData = (await planResp.json()) as {
      evaluationId: string;
      builds: Array<{ id: string; drvPath: string }>;
    };
    const alpha = planData.builds.find((b) => b.drvPath === "/nix/store/111-alpha-1.0.drv")!;
    const beta = planData.builds.find((b) => b.drvPath === "/nix/store/222-beta-2.0.drv")!;

    const eventResp = await app.request("/api/v1/ingest/events", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        evaluationId: planData.evaluationId,
        events: [
          {
            stream: "stdout",
            chunk: [
              "building '/nix/store/111-alpha-1.0.drv'",
              "alpha-line",
              "beta> compiling beta",
              '@nix {"action":"msg","drv":"/nix/store/111-alpha-1.0.drv","msg":"done"}',
            ].join("\n"),
          },
        ],
      }),
    });
    expect(eventResp.status).toBe(200);
    const eventJson = (await eventResp.json()) as { appendedChunks: number };
    expect(eventJson.appendedChunks).toBe(3);

    const alphaChunks = await readLogChunks(db, { buildId: alpha.id });
    const betaChunks = await readLogChunks(db, { buildId: beta.id });
    expect(alphaChunks.map((chunk) => decodeUtf8(chunk.payload)).join("")).toContain("alpha-line");
    expect(alphaChunks.map((chunk) => decodeUtf8(chunk.payload)).join("")).toContain(
      '"drv":"/nix/store/111-alpha-1.0.drv"',
    );
    expect(betaChunks.map((chunk) => decodeUtf8(chunk.payload)).join("")).toBe(
      "beta> compiling beta\n",
    );

    await db.run("UPDATE builds SET status = 'succeeded' WHERE evaluation_id = ?", [
      planData.evaluationId,
    ]);
    const completeResp = await app.request("/api/v1/ingest/complete", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        evaluationId: planData.evaluationId,
        status: "succeeded",
      }),
    });
    expect(completeResp.status).toBe(200);
    expect(
      frames.some(
        (entry) =>
          entry.evaluationId === planData.evaluationId &&
          entry.frame.type === "control" &&
          entry.frame.state === "eof" &&
          entry.frame.outcome === "success" &&
          entry.frame.kind === "user" &&
          entry.frame.workflow !== undefined &&
          entry.frame.step === 1 &&
          entry.frame.message !== undefined,
      ),
    ).toBe(true);
  });
});
