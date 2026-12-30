import { describe, expect, it } from "vitest";
import { createApp, runMaintenance } from "../../src/server/app.ts";
import { createFirnCache } from "../../src/server/caches/firn.ts";
import { loadServerConfig } from "../../src/server/config/config.ts";
import { signClaimToken, signGitHubWebhookPayload } from "../../src/server/crypto/hmac.ts";
import { clearJwksCache, generateEs256KeyPair, signEs256Jwt } from "../../src/server/crypto/jwt.ts";
import { createNodeSqliteDatabase, runMigrations } from "../../src/server/db/node-sqlite.ts";
import {
  appendLogChunk,
  findOrCreateEvaluation,
  getBuildById,
  listAttemptsForBuild,
  listBuildsForEvaluation,
  upsertBuildPlan,
  upsertJobset,
  upsertProject,
} from "../../src/server/db/repository.ts";
import { InMemoryLogStreamHub } from "../../src/server/do/log-stream.ts";
import { clearDidCache } from "../../src/server/facades/spindle/auth.ts";
import { buildPipelineChannelKey } from "../../src/server/facades/spindle/mapping.ts";
import type { ComputeProvider } from "../../src/server/providers/provider.ts";
import { encodeBase64Url, encodeJsonBase64Url, encodeUtf8 } from "../../src/shared/encoding.ts";
import type { SpindleLogFrame } from "../../src/shared/protocol.ts";

async function createOidcSigner() {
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
    kid: "integration-oidc-1",
    use: "sig",
    alg: "RS256",
  };
  async function sign(claims: Record<string, unknown>): Promise<string> {
    const header = encodeJsonBase64Url({ alg: "RS256", typ: "JWT", kid: "integration-oidc-1" });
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
  return { sign, publicJwk };
}

describe("end-to-end server integration", () => {
  it("connects OIDC ingest, log streams, fallback claim/complete, Hydra UI/JSON, Spindle XRPC, and webhook fallback", async () => {
    clearJwksCache();
    clearDidCache();

    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      await upsertProject(db, {
        slug: "acme/widgets",
        displayName: "Widgets",
        forge: "github",
        repoUrl: "https://github.com/acme/widgets",
        defaultBranch: "main",
      });

      const oidc = await createOidcSigner();
      const spindleKeys = await generateEs256KeyPair();
      const knotKeys = await generateEs256KeyPair();
      const ownerKeys = await generateEs256KeyPair();
      const spindleDid = "did:web:ci.example.com";
      const knotHost = "knot.example.com";
      const knotDid = `did:web:${knotHost}`;
      const ownerDid = "did:plc:owner12345";
      const claimSecret = "integration-claim-secret";
      const webhookSecret = "integration-webhook-secret";

      const config = loadServerConfig({
        UNICI_PUBLIC_BASE_URL: "https://ci.example.com",
        UNICI_CLAIM_SECRET: claimSecret,
        UNICI_GITHUB_WEBHOOK_SECRET: webhookSecret,
        UNICI_GITHUB_INSTALLATION_ID: "42",
        UNICI_SPINDLE_ENABLED: "true",
        UNICI_SPINDLE_HOSTNAME: "ci.example.com",
        UNICI_SPINDLE_DID: spindleDid,
        UNICI_SPINDLE_PRIVATE_KEY_JWK: JSON.stringify(spindleKeys.privateJwk),
        UNICI_SPINDLE_ADMISSION: "allowlist",
        UNICI_SPINDLE_ALLOWED_DIDS: ownerDid,
      });

      const dispatched: Array<{ attemptId: string; buildId: string; trustTier: string }> = [];
      const cancelledRuns: string[] = [];
      const checkRunCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
      let extCounter = 0;

      const provider: ComputeProvider = {
        id: "cloud-main",
        kind: "cnb",
        trustTier: ["trusted_only", "ephemeral_sandboxed"],
        capabilities: {
          systems: ["x86_64-linux", "aarch64-darwin"],
          maxMemoryMb: 32_768,
          maxDiskGb: 100,
          maxTimeoutSec: 3600,
          priority: 10,
        },
        async dispatch(req) {
          extCounter += 1;
          dispatched.push({
            attemptId: req.attemptId,
            buildId: req.buildId,
            trustTier: req.trustTier,
          });
          return { externalRunId: `ext-run-${extCounter}` };
        },
        async cancel(externalRunId) {
          cancelledRuns.push(externalRunId);
        },
      };

      const hub = new InMemoryLogStreamHub();
      const didKeys = new Map<string, CryptoKey>([
        [knotDid, knotKeys.publicKey],
        [ownerDid, ownerKeys.publicKey],
      ]);

      const app = createApp({
        db,
        config,
        logStreamHub: hub,
        onSpindleCatchupSync: async () => {},
        providers: [provider],
        caches: [
          createFirnCache({
            id: "firn-main",
            baseUrl: "https://cache.example.com",
            manualPushToken: "main-write-token",
          }),
        ],
        githubAppTokens: {
          async getInstallationToken() {
            return "ghs_test_token";
          },
          clearCache() {},
        },
        githubInstallationId: "42",
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.endsWith("/.well-known/jwks")) {
            return Response.json({ keys: [oidc.publicJwk] });
          }
          if (url.includes("/check-runs")) {
            checkRunCalls.push({
              url,
              body: JSON.parse(String(init?.body)) as Record<string, unknown>,
            });
            return Response.json({ id: checkRunCalls.length, name: "check" });
          }
          return new Response("unexpected fetch", { status: 500 });
        },
        resolveDidKeys: async (did) => {
          const key = didKeys.get(did);
          if (!key) {
            throw new Error(`Unknown DID: ${did}`);
          }
          return [key];
        },
        loadStylesheet: () => "body { margin: 0; }",
        loadFallbackPolicy: async () => `
[fallback]
enabled = true
triggers = ["push", "pull_request"]
systems = ["aarch64-darwin"]
`,
        resolveTriggerContext: async () => ({
          trigger: "push",
          prNumber: null,
          isForkPr: false,
        }),
        fetchAnnotations: async () => [
          { message: "The job was not acquired by Runner of type hosted" },
        ],
      });

      // Health and stylesheet routes carry nosniff header
      const healthResp = await app.request("/healthz");
      expect(healthResp.status).toBe(200);
      expect(healthResp.headers.get("x-content-type-options")).toBe("nosniff");

      const cssResp = await app.request("/styles.css");
      expect(cssResp.status).toBe(200);
      expect(cssResp.headers.get("content-type")).toContain("text/css");

      // GitHub OIDC trusted main-branch plan
      const mainToken = await oidc.sign({
        repository: "acme/widgets",
        repository_id: "123456",
        run_id: "7001",
        run_attempt: "1",
        sha: "commit-main-1",
        event_name: "push",
        ref: "refs/heads/main",
        ref_protected: "true",
      });
      const planResp = await app.request("/api/v1/ingest/plan", {
        method: "POST",
        headers: {
          authorization: `Bearer ${mainToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          projectSlug: "acme/widgets",
          jobsetName: "main",
          commitSha: "commit-main-1",
          gitRef: "refs/heads/main",
          trustTier: "trusted_only",
          binding: {
            platform: "github",
            repoFullName: "evil/other-repo",
            installationId: "9999",
          },
          builds: [
            {
              attrPath: "packages.x86_64-linux.app",
              system: "x86_64-linux",
              drvPath: "/nix/store/app.drv",
              nixName: "app-1.0",
              outputs: [{ name: "out", outPath: "/nix/store/app-out" }],
            },
            {
              attrPath: "packages.x86_64-linux.oom",
              system: "x86_64-linux",
              drvPath: "/nix/store/oom.drv",
              nixName: "oom-1.0",
              outputs: [{ name: "out", outPath: "/nix/store/oom-out" }],
            },
          ],
        }),
      });
      expect(planResp.status).toBe(201);
      const planData = (await planResp.json()) as {
        evaluationId: string;
        builds: Array<{ id: string; attrPath: string }>;
      };
      const evalId = planData.evaluationId;
      const buildId = planData.builds.find((b) => b.attrPath === "packages.x86_64-linux.app")!.id;
      const oomBuildId = planData.builds.find(
        (b) => b.attrPath === "packages.x86_64-linux.oom",
      )!.id;
      expect(checkRunCalls.length).toBeGreaterThanOrEqual(1);
      // Verify check-run creation uses authenticated repo and server installation, not client binding
      expect(checkRunCalls[0]?.url).toContain("/repos/acme/widgets/check-runs");
      expect(checkRunCalls[0]?.url).not.toContain("evil/other-repo");

      // Subscribe to pipeline channel before ingesting events and completion
      const receivedFrames: SpindleLogFrame[] = [];
      let closeCalled = false;
      hub.subscribe(
        buildPipelineChannelKey(evalId),
        (frame) => {
          receivedFrames.push(frame);
        },
        () => {
          closeCalled = true;
        },
      );

      // @nix log event + eval-level failure event without buildId/drvPath
      const eventsResp = await app.request("/api/v1/ingest/events", {
        method: "POST",
        headers: {
          authorization: `Bearer ${mainToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          evaluationId: evalId,
          events: [
            {
              buildId,
              stream: "stdout",
              chunk: '@nix {"action":"msg","level":3,"msg":"building app"}\n',
            },
            {
              stream: "system",
              failureKind: "oom",
              failureMessage: "Job failed (oom)",
            },
          ],
        }),
      });
      expect(eventsResp.status).toBe(200);
      const eventsData = (await eventsResp.json()) as {
        appendedChunks: number;
        evalEventsRecorded: number;
      };
      expect(eventsData.appendedChunks).toBe(1);
      expect(eventsData.evalEventsRecorded).toBe(1);
      expect(receivedFrames.some((frame) => frame.type === "data")).toBe(true);

      // failed_build does not dispatch fallback
      const drvFailResp = await app.request("/api/v1/ingest/complete", {
        method: "POST",
        headers: {
          authorization: `Bearer ${mainToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          evaluationId: evalId,
          buildId,
          status: "failed",
          failureKind: "drv_failed",
        }),
      });
      expect(
        ((await drvFailResp.json()) as { dispatchedFallback: boolean }).dispatchedFallback,
      ).toBe(false);
      expect(dispatched).toHaveLength(0);

      // oom on a non-terminal build triggers cloud fallback
      const oomResp = await app.request("/api/v1/ingest/complete", {
        method: "POST",
        headers: {
          authorization: `Bearer ${mainToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          evaluationId: evalId,
          buildId: oomBuildId,
          status: "failed",
          failureKind: "oom",
        }),
      });
      const oomData = (await oomResp.json()) as {
        dispatchedFallback: boolean;
        fallbackAttemptId: string;
      };
      expect(oomData.dispatchedFallback).toBe(true);
      expect(dispatched).toHaveLength(1);

      // Claim returns CacheWriteCredentials[] for trusted main ref
      const claimToken = await signClaimToken({
        attemptId: oomData.fallbackAttemptId,
        exp: Math.floor(Date.now() / 1000) + 600,
        secret: claimSecret,
      });
      const claimResp = await app.request("/api/v1/attempts/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: claimToken, runnerName: "cloud-runner-1" }),
      });
      expect(claimResp.status).toBe(200);
      const claimData = (await claimResp.json()) as {
        writeCredentials: Array<{ kind: string; cacheName: string; scope: string }>;
      };
      expect(claimData.writeCredentials).toEqual([
        expect.objectContaining({
          cacheId: "firn-main",
          kind: "firn",
          cacheName: "main",
          scope: "main",
        }),
      ]);

      // Complete Attempt #1 -> EOF emitted and hub channel closed
      const completeResp = await app.request("/api/v1/attempts/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: claimToken,
          status: "succeeded",
          outputs: [{ name: "out", outPath: "/nix/store/app-out-2" }],
        }),
      });
      expect(completeResp.status).toBe(200);
      expect(await getBuildById(db, oomBuildId)).toMatchObject({ status: "succeeded" });
      expect(receivedFrames.some((f) => f.type === "control" && f.state === "eof")).toBe(true);
      expect(hub.subscriberCount(buildPipelineChannelKey(evalId))).toBe(0);
      expect(closeCalled).toBe(true);

      // Hydra HTML carries strict CSP and JSON returns structured eval data
      const hydraHtmlResp = await app.request("/", { headers: { accept: "text/html" } });
      expect(hydraHtmlResp.status).toBe(200);
      expect(hydraHtmlResp.headers.get("content-security-policy")).toContain("style-src 'self'");
      expect(hydraHtmlResp.headers.get("vary")).toContain("Accept");

      const hydraJsonResp = await app.request(`/eval/${encodeURIComponent(evalId)}`, {
        headers: { accept: "application/json" },
      });
      expect(hydraJsonResp.status).toBe(200);
      expect(((await hydraJsonResp.json()) as { evaluationId: string }).evaluationId).toBe(evalId);

      // Tangled Spindle declare -> notifyEvent dual-push dedup -> queryPipelines -> getPipeline -> approve -> cancel
      const authHeader = async (privateKey: CryptoKey, issuer: string, lxm: string) => {
        const token = await signEs256Jwt({
          privateKey,
          issuer,
          audience: spindleDid,
          lxm,
        });
        return { authorization: `Bearer ${token}`, "content-type": "application/json" };
      };

      const declareResp = await app.request("/xrpc/org.tangled.ci.declareRepo", {
        method: "POST",
        headers: await authHeader(ownerKeys.privateKey, ownerDid, "org.tangled.ci.declareRepo"),
        body: JSON.stringify({ did: ownerDid, name: "demo", knot: knotHost }),
      });
      expect(declareResp.status).toBe(200);

      const notifyBody = {
        kind: "pull_request",
        did: ownerDid,
        repo: { did: ownerDid, name: "demo", knot: knotHost },
        ref: "refs/pull/4/head",
        rev: "tangled-sha-4",
        pullRkey: "pull4",
      };
      const notifyHeaders = await authHeader(
        knotKeys.privateKey,
        knotDid,
        "org.tangled.event.notifyEvent",
      );
      const notify1 = (await (
        await app.request("/xrpc/org.tangled.event.notifyEvent", {
          method: "POST",
          headers: notifyHeaders,
          body: JSON.stringify(notifyBody),
        })
      ).json()) as { pipelineId: string; created: boolean; deduplicated: boolean };
      const notify2 = (await (
        await app.request("/xrpc/org.tangled.event.notifyEvent", {
          method: "POST",
          headers: await authHeader(knotKeys.privateKey, knotDid, "org.tangled.event.notifyEvent"),
          body: JSON.stringify(notifyBody),
        })
      ).json()) as { pipelineId: string; created: boolean; deduplicated: boolean };
      expect(notify1.created).toBe(true);
      expect(notify2.deduplicated).toBe(true);
      expect(notify2.pipelineId).toBe(notify1.pipelineId);

      // Replaying the exact same service-auth JWT jti is rejected
      const replayResp = await app.request("/xrpc/org.tangled.event.notifyEvent", {
        method: "POST",
        headers: notifyHeaders,
        body: JSON.stringify(notifyBody),
      });
      expect(replayResp.status).toBe(401);

      // Seed a queued build on the PR pipeline so approvePipeline dispatches it sandboxed
      const evalRow = await db.first<{ project_id: string; jobset_id: string }>(
        "SELECT project_id, jobset_id FROM evaluations WHERE id = ?",
        [notify1.pipelineId],
      );
      const [prBuild] = await upsertBuildPlan(db, {
        evaluationId: notify1.pipelineId,
        projectId: evalRow!.project_id,
        jobsetId: evalRow!.jobset_id,
        trustTier: "ephemeral_sandboxed",
        builds: [
          {
            attrPath: "checks.x86_64-linux.test",
            system: "x86_64-linux",
            drvPath: "/nix/store/pr-test.drv",
            nixName: "pr-test",
            outputs: [{ name: "out", outPath: "/nix/store/pr-test-out" }],
          },
        ],
      });

      const queryResp = await app.request(
        `/xrpc/org.tangled.ci.queryPipelines?repo=${encodeURIComponent(`${ownerDid}/demo`)}`,
      );
      expect(queryResp.status).toBe(200);
      expect(
        ((await queryResp.json()) as { pipelines: Array<{ id: string }> }).pipelines[0]?.id,
      ).toBe(notify1.pipelineId);

      const getResp = await app.request(
        `/xrpc/org.tangled.ci.getPipeline?pipeline=${encodeURIComponent(notify1.pipelineId)}`,
      );
      expect(getResp.status).toBe(200);
      expect(((await getResp.json()) as { jobs: Array<{ id: string }> }).jobs[0]?.id).toBe(
        prBuild!.id,
      );

      const approveResp = await app.request("/xrpc/org.tangled.ci.approvePipeline", {
        method: "POST",
        headers: await authHeader(ownerKeys.privateKey, ownerDid, "org.tangled.ci.approvePipeline"),
        body: JSON.stringify({ pipelineId: notify1.pipelineId, approved: true }),
      });
      expect(approveResp.status).toBe(200);
      expect(dispatched[dispatched.length - 1]).toMatchObject({
        buildId: prBuild!.id,
        trustTier: "ephemeral_sandboxed",
      });
      const prAttempts = await listAttemptsForBuild(db, prBuild!.id);
      expect(prAttempts).toHaveLength(1);

      const cancelResp = await app.request("/xrpc/org.tangled.ci.cancelPipeline", {
        method: "POST",
        headers: await authHeader(ownerKeys.privateKey, ownerDid, "org.tangled.ci.cancelPipeline"),
        body: JSON.stringify({ pipelineId: notify1.pipelineId, reason: "superseded" }),
      });
      expect(cancelResp.status).toBe(200);
      expect(cancelledRuns).toEqual([prAttempts[0]!.externalRunId]);

      // GitHub workflow_job runner_not_acquired annotation triggers fallback dispatch
      const webhookPayload = JSON.stringify({
        action: "completed",
        repository: { full_name: "acme/widgets" },
        installation: { id: 42 },
        workflow_job: {
          id: 5001,
          run_id: 9001,
          workflow_name: "ci",
          name: "build-darwin",
          head_branch: "main",
          head_sha: "darwin-sha-1",
          created_at: new Date(Date.now() + 10_000).toISOString(),
          conclusion: "cancelled",
          runner_id: null,
          labels: ["macos-15"],
          steps: [],
        },
      });
      const sig = await signGitHubWebhookPayload({
        payload: webhookPayload,
        secret: webhookSecret,
      });
      const whResp = await app.request("/api/v1/webhooks/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "workflow_job",
          "x-hub-signature-256": sig,
        },
        body: webhookPayload,
      });
      expect(whResp.status).toBe(200);
      expect(await whResp.json()).toMatchObject({
        ok: true,
        failureKind: "runner_not_acquired",
        system: "aarch64-darwin",
        dispatched: true,
      });

      // Bounded maintenance GC removes only old log chunks
      await appendLogChunk(db, { buildId, payload: "old-line" });
      await db.run("UPDATE log_chunks SET created_at = ?", [1000]);
      const gcResult = await runMaintenance({ db, nowMs: 1000 + 8 * 24 * 60 * 60 * 1000 });
      expect(gcResult.deletedLogChunks).toBeGreaterThanOrEqual(1);
    } finally {
      db.close();
    }
  });

  it("leaves 101 WebSocket upgrade responses untouched and chunks attachBuildOutputs under D1 param limits", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const project = await upsertProject(db, {
        slug: "did:plc:owner12345/many",
        displayName: "Many",
        forge: "tangled",
        repoUrl: "https://knot.example.com/did:plc:owner12345/many",
      });
      const jobset = await upsertJobset(db, { projectId: project.id, name: "default" });
      const { evaluation } = await findOrCreateEvaluation(db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "many-sha",
      });
      await upsertBuildPlan(db, {
        evaluationId: evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: Array.from({ length: 105 }, (_, index) => ({
          attrPath: `packages.p${index}`,
          system: "x86_64-linux",
          drvPath: `/nix/store/p${index}.drv`,
          nixName: `p${index}`,
          outputs: [{ name: "out", outPath: `/nix/store/p${index}-out` }],
        })),
      });

      const paramCounts: number[] = [];
      const guardedDb = {
        ...db,
        all<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
          paramCounts.push(params?.length ?? 0);
          return db.all<T>(sql, params as never);
        },
      };
      const listedBuilds = await listBuildsForEvaluation(guardedDb, evaluation.id);
      expect(listedBuilds).toHaveLength(105);
      expect(listedBuilds.every((build) => build.outputs.length === 1)).toBe(true);
      expect(Math.max(...paramCounts)).toBeLessThanOrEqual(80);

      // Simulate workerd's immutable-header 101 WebSocket upgrade response
      const immutableHeaders = new Headers();
      const origAppend = immutableHeaders.append.bind(immutableHeaders);
      immutableHeaders.append = () => {
        throw new TypeError("Can't modify immutable headers.");
      };
      immutableHeaders.set = () => {
        throw new TypeError("Can't modify immutable headers.");
      };
      origAppend("upgrade", "websocket");
      const upgradeResponse = new Response(null, { status: 200 });
      Object.defineProperties(upgradeResponse, {
        status: { value: 101 },
        headers: { value: immutableHeaders },
        webSocket: { value: { tag: "ws-slot" } },
      });

      const app = createApp({
        db,
        config: loadServerConfig({ UNICI_PUBLIC_BASE_URL: "https://ci.example.com" }),
        logStreamUpgrade: async () => upgradeResponse,
      });
      const resp = await app.request(
        `/xrpc/org.tangled.ci.subscribePipelineLogs?repo=${encodeURIComponent(project.slug)}&pipeline=${encodeURIComponent(evaluation.id)}`,
        { headers: { upgrade: "websocket" } },
      );
      expect(resp).toBe(upgradeResponse);
      expect(resp.status).toBe(101);
      expect((resp as unknown as { webSocket: { tag: string } }).webSocket.tag).toBe("ws-slot");
    } finally {
      db.close();
    }
  });
});
