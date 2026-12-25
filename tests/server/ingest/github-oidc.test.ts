import { describe, expect, it } from "vitest";
import { createFirnCache } from "../../../src/server/caches/firn.ts";
import { loadServerConfig } from "../../../src/server/config/config.ts";
import { signClaimToken } from "../../../src/server/crypto/hmac.ts";
import { clearJwksCache } from "../../../src/server/crypto/jwt.ts";
import { createNodeSqliteDatabase, runMigrations } from "../../../src/server/db/node-sqlite.ts";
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
} from "../../../src/server/db/repository.ts";
import { createGithubIngestRoutes } from "../../../src/server/ingest/github-oidc.ts";
import type { ComputeProvider } from "../../../src/server/providers/provider.ts";
import { encodeBase64Url, encodeJsonBase64Url, encodeUtf8 } from "../../../src/shared/encoding.ts";
import type { SpindleLogFrame } from "../../../src/shared/protocol.ts";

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

    // drv_failed never triggers fallback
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

    // oom triggers fallback dispatch
    const oomResp = await app.request("/api/v1/ingest/complete", {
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
    const refreshedBuild = await getBuildById(db, checkBuild.id);
    expect(refreshedBuild?.status).toBe("succeeded");
    const attempts = await listAttemptsForBuild(db, checkBuild.id);
    expect(attempts).toHaveLength(2);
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
});
