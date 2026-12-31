import { describe, expect, it } from "vitest";
import { loadServerConfig } from "../../../../src/server/config/config.ts";
import {
  buildDidWebDocument,
  generateEs256KeyPair,
  signEs256Jwt,
  verifyEs256Jwt,
} from "../../../../src/server/crypto/jwt.ts";
import { createNodeSqliteDatabase, runMigrations } from "../../../../src/server/db/node-sqlite.ts";
import {
  appendLogChunk,
  createAttempt,
  findOrCreateEvaluation,
  listAttemptsForBuild,
  listBuildsForEvaluation,
  listEvalBindings,
  upsertBuildPlan,
  upsertJobset,
  upsertProject,
} from "../../../../src/server/db/repository.ts";
import {
  clearDidCache,
  createDidResolver,
  resolveDidDocumentUrl,
  validateKnotHostOrDid,
} from "../../../../src/server/facades/spindle/auth.ts";
import { buildPipelineChannelKey } from "../../../../src/server/facades/spindle/mapping.ts";
import { createSpindleRoutes } from "../../../../src/server/facades/spindle/spindle.ts";
import { createFakeLogStreamDoHarness } from "../../do/fake-log-stream-do.ts";
import {
  spindleGetPipelineSchema,
  spindleGetWorkflowDefinitionSchema,
  spindleListWorkflowDefinitionsSchema,
  spindleQueryPipelinesSchema,
  type SpindleLogFrame,
} from "../../../../src/shared/protocol.ts";
import * as v from "valibot";

const spindleHost = "ci.example.com";
const spindleDid = `did:web:${spindleHost}`;
const knotHost = "knot.example.com";
const knotDid = `did:web:${knotHost}`;
const ownerDid = "did:plc:owner12345";
const collaboratorDid = "did:plc:collab67890";
const outsiderDid = "did:plc:outsider999";

async function setupHarness() {
  clearDidCache();
  const db = createNodeSqliteDatabase(":memory:");
  await runMigrations(db);

  const spindleKeys = await generateEs256KeyPair();
  const knotKeys = await generateEs256KeyPair();
  const ownerKeys = await generateEs256KeyPair();
  const collaboratorKeys = await generateEs256KeyPair();
  const outsiderKeys = await generateEs256KeyPair();

  const config = loadServerConfig({
    UNICI_PUBLIC_BASE_URL: `https://${spindleHost}`,
    UNICI_SPINDLE_ENABLED: "true",
    UNICI_SPINDLE_HOSTNAME: spindleHost,
    UNICI_SPINDLE_DID: spindleDid,
    UNICI_SPINDLE_PRIVATE_KEY_JWK: JSON.stringify(spindleKeys.privateJwk),
    UNICI_SPINDLE_ADMISSION: "allowlist",
    UNICI_SPINDLE_ALLOWED_DIDS: ownerDid,
  });

  const keyByDid = new Map<string, CryptoKey>([
    [knotDid, knotKeys.publicKey],
    [ownerDid, ownerKeys.publicKey],
    [collaboratorDid, collaboratorKeys.publicKey],
    [outsiderDid, outsiderKeys.publicKey],
  ]);

  const doHarness = createFakeLogStreamDoHarness();
  const events: string[] = [];
  let catchupCalls = 0;
  let approvedCalls = 0;
  let cancelledCalls = 0;

  const app = createSpindleRoutes({
    db,
    config,
    logStreamHub: doHarness.hub,
    logStreamUpgrade: doHarness.upgrade,
    resolveDidKeys: async (did) => {
      const key = keyByDid.get(did);
      if (!key) {
        throw new Error(`Unknown DID: ${did}`);
      }
      return [key];
    },
    getRepo: async (did, name) => {
      if (did === ownerDid && name === "widgets") {
        return {
          did: ownerDid,
          name: "widgets",
          knot: knotHost,
          knotDid,
          collaborators: [collaboratorDid],
        };
      }
      return null;
    },
    onPipelineRequested: async ({ evaluation, created }) => {
      events.push(`${evaluation.id}:${created}`);
    },
    onCatchupSync: async () => {
      catchupCalls += 1;
      throw new Error("transient jetstream timeout");
    },
    onCatchupError: () => {
      // Expected fail-open error in test
    },
    onCancel: async ({ cancelledBuildIds }) => {
      cancelledCalls += cancelledBuildIds.length;
    },
    onApprove: async () => {
      approvedCalls += 1;
    },
  });

  const authHeader = async (
    privateKey: CryptoKey,
    issuer: string,
    lxm: string,
    aud = spindleDid,
  ) => {
    const token = await signEs256Jwt({ privateKey, issuer, audience: aud, lxm });
    return { authorization: `Bearer ${token}`, "content-type": "application/json" };
  };

  return {
    db,
    app,
    spindleKeys,
    knotKeys,
    ownerKeys,
    collaboratorKeys,
    outsiderKeys,
    doHarness,
    authHeader,
    events,
    getCatchupCalls: () => catchupCalls,
    getApprovedCalls: () => approvedCalls,
    getCancelledCalls: () => cancelledCalls,
  };
}

describe("spindle auth helpers", () => {
  it("resolves did:key multibase P-256, did:web documents, and rejects SSRF/traversal DIDs", async () => {
    clearDidCache();
    const pair = await generateEs256KeyPair();
    const fetchCalls: string[] = [];
    const resolver = createDidResolver({
      plcDirectoryUrl: "https://plc.directory",
      fetchImpl: async (input) => {
        const url = String(input);
        fetchCalls.push(url);
        if (url === "https://knot.example.com/.well-known/did.json") {
          return Response.json(
            buildDidWebDocument({
              hostname: "knot.example.com",
              publicKeyMultibase: pair.publicKeyMultibase,
            }),
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    const didKeyKeys = await resolver(pair.didKey);
    expect(didKeyKeys).toHaveLength(1);
    const token = await signEs256Jwt({
      privateKey: pair.privateKey,
      issuer: pair.didKey,
      audience: spindleDid,
      lxm: "org.tangled.event.notifyEvent",
    });
    const verified = await verifyEs256Jwt({
      token,
      publicKey: didKeyKeys[0]!,
      expectedIssuer: pair.didKey,
      expectedAudience: spindleDid,
      expectedLxm: "org.tangled.event.notifyEvent",
    });
    expect(verified.iss).toBe(pair.didKey);

    const webKeys = await resolver("did:web:knot.example.com");
    expect(webKeys).toHaveLength(1);
    expect(fetchCalls).toEqual(["https://knot.example.com/.well-known/did.json"]);
    await resolver("did:web:knot.example.com");
    expect(fetchCalls).toHaveLength(1);

    expect(
      resolveDidDocumentUrl("did:web:knot.example.com%3A8443:team", "https://plc.directory"),
    ).toBe("https://knot.example.com:8443/team/did.json");
    expect(() => resolveDidDocumentUrl("did:plc:../../secret", "https://plc.directory")).toThrow();
    expect(() =>
      resolveDidDocumentUrl("did:web:user@evil.example.com", "https://plc.directory"),
    ).toThrow();
    expect(() =>
      resolveDidDocumentUrl("did:web:evil.example.com#frag", "https://plc.directory"),
    ).toThrow();
    expect(() => resolveDidDocumentUrl("did:web:127.0.0.1", "https://plc.directory")).toThrow();
    expect(() =>
      resolveDidDocumentUrl("did:web:169.254.169.254", "https://plc.directory"),
    ).toThrow();
    expect(validateKnotHostOrDid("knot.example.com")).toBe("knot.example.com");
    expect(validateKnotHostOrDid("did:web:knot.example.com")).toBe("did:web:knot.example.com");
    expect(validateKnotHostOrDid("did:web:169.254.169.254")).toBeNull();
    expect(validateKnotHostOrDid("did:plc:../bad")).toBeNull();
    expect(validateKnotHostOrDid("https://user:pass@knot.example.com")).toBeNull();
    expect(validateKnotHostOrDid("http://knot.example.com")).toBeNull();
    expect(validateKnotHostOrDid("https://169.254.169.254")).toBeNull();
  });
});

describe("spindle XRPC routes", () => {
  it("serves DID document, health, and workflow definitions", async () => {
    const h = await setupHarness();
    try {
      const didRes = await h.app.request("/.well-known/did.json");
      expect(didRes.status).toBe(200);
      const didDoc = (await didRes.json()) as { id: string; service: Array<{ type: string }> };
      expect(didDoc.id).toBe(spindleDid);
      expect(didDoc.service[0]?.type).toBe("TangledSpindle");

      expect((await h.app.request("/_health")).status).toBe(200);
      expect((await h.app.request("/xrpc/_health")).status).toBe(200);

      const listRes = await h.app.request(
        `/xrpc/org.tangled.ci.listWorkflowDefinitions?repo=${encodeURIComponent(`${ownerDid}/widgets`)}`,
      );
      expect(listRes.status).toBe(200);
      const list = v.parse(spindleListWorkflowDefinitionsSchema, await listRes.json());
      expect(list.workflows[0]?.name).toBe("nix-flake");

      const badRepoRes = await h.app.request(
        "/xrpc/org.tangled.ci.listWorkflowDefinitions?repo=bad",
      );
      expect(badRepoRes.status).toBe(400);

      const getRes = await h.app.request(
        "/xrpc/org.tangled.ci.getWorkflowDefinition?workflow=nix-flake",
      );
      expect(getRes.status).toBe(200);
      const def = v.parse(spindleGetWorkflowDefinitionSchema, await getRes.json());
      expect(def.workflow.path).toBe(".tangled/workflows/nix-flake.yml");

      expect(
        (await h.app.request("/xrpc/org.tangled.ci.getWorkflowDefinition?workflow=missing")).status,
      ).toBe(404);
    } finally {
      h.db.close();
    }
  });

  it("enforces Service Auth, admission, knot DID checks, and dual-push commit deduplication", async () => {
    const h = await setupHarness();
    try {
      const unauth = await h.app.request("/xrpc/org.tangled.ci.declareRepo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ did: ownerDid, name: "widgets", knot: knotHost }),
      });
      expect(unauth.status).toBe(401);

      const wrongLxm = await h.app.request("/xrpc/org.tangled.ci.declareRepo", {
        method: "POST",
        headers: await h.authHeader(h.ownerKeys.privateKey, ownerDid, "org.tangled.wrong.method"),
        body: JSON.stringify({ did: ownerDid, name: "widgets", knot: knotHost }),
      });
      expect(wrongLxm.status).toBe(401);

      const wrongAud = await h.app.request("/xrpc/org.tangled.ci.declareRepo", {
        method: "POST",
        headers: await h.authHeader(
          h.ownerKeys.privateKey,
          ownerDid,
          "org.tangled.ci.declareRepo",
          "did:web:other.example.com",
        ),
        body: JSON.stringify({ did: ownerDid, name: "widgets", knot: knotHost }),
      });
      expect(wrongAud.status).toBe(401);

      const deniedAdmission = await h.app.request("/xrpc/org.tangled.ci.declareRepo", {
        method: "POST",
        headers: await h.authHeader(
          h.outsiderKeys.privateKey,
          outsiderDid,
          "org.tangled.ci.declareRepo",
        ),
        body: JSON.stringify({ did: outsiderDid, name: "demo", knot: knotHost }),
      });
      expect(deniedAdmission.status).toBe(403);

      const badKnot = await h.app.request("/xrpc/org.tangled.ci.declareRepo", {
        method: "POST",
        headers: await h.authHeader(h.ownerKeys.privateKey, ownerDid, "org.tangled.ci.declareRepo"),
        body: JSON.stringify({ did: ownerDid, name: "widgets", knot: "http://169.254.169.254" }),
      });
      expect(badKnot.status).toBe(400);

      const declareOk = await h.app.request("/xrpc/org.tangled.ci.declareRepo", {
        method: "POST",
        headers: await h.authHeader(h.ownerKeys.privateKey, ownerDid, "org.tangled.ci.declareRepo"),
        body: JSON.stringify({ did: ownerDid, name: "widgets", knot: knotHost }),
      });
      expect(declareOk.status).toBe(200);

      const spoofedPush = await h.app.request("/xrpc/org.tangled.event.notifyEvent", {
        method: "POST",
        headers: await h.authHeader(
          h.outsiderKeys.privateKey,
          outsiderDid,
          "org.tangled.event.notifyEvent",
        ),
        body: JSON.stringify({
          kind: "push",
          did: ownerDid,
          repo: { did: ownerDid, name: "widgets", knot: knotHost },
          ref: "refs/heads/main",
          rev: "deadbeef1",
        }),
      });
      expect(spoofedPush.status).toBe(403);

      const push1 = await h.app.request("/xrpc/org.tangled.event.notifyEvent", {
        method: "POST",
        headers: await h.authHeader(
          h.knotKeys.privateKey,
          knotDid,
          "org.tangled.event.notifyEvent",
        ),
        body: JSON.stringify({
          kind: "push",
          did: ownerDid,
          repo: { did: ownerDid, name: "widgets", knot: knotHost },
          ref: "refs/heads/main",
          rev: "deadbeef1",
          rkey: "rk-1",
        }),
      });
      expect(push1.status).toBe(200);
      const push1Body = (await push1.json()) as {
        pipelineId: string;
        created: boolean;
        deduplicated: boolean;
      };
      expect(push1Body.created).toBe(true);
      expect(push1Body.deduplicated).toBe(false);

      // Dual-push on the same commit merges onto the existing evaluation with an extra binding
      const push2 = await h.app.request("/xrpc/org.tangled.event.notifyEvent", {
        method: "POST",
        headers: await h.authHeader(
          h.knotKeys.privateKey,
          knotDid,
          "org.tangled.event.notifyEvent",
        ),
        body: JSON.stringify({
          kind: "push",
          did: ownerDid,
          repo: { did: ownerDid, name: "widgets", knot: knotHost },
          ref: "refs/heads/main",
          rev: "deadbeef1",
          rkey: "rk-2",
        }),
      });
      expect(push2.status).toBe(200);
      const push2Body = (await push2.json()) as {
        pipelineId: string;
        created: boolean;
        deduplicated: boolean;
      };
      expect(push2Body.pipelineId).toBe(push1Body.pipelineId);
      expect(push2Body.created).toBe(false);
      expect(push2Body.deduplicated).toBe(true);
      expect(await listEvalBindings(h.db, push1Body.pipelineId)).toHaveLength(2);

      const manualByCollab = await h.app.request("/xrpc/org.tangled.event.notifyEvent", {
        method: "POST",
        headers: await h.authHeader(
          h.collaboratorKeys.privateKey,
          collaboratorDid,
          "org.tangled.event.notifyEvent",
        ),
        body: JSON.stringify({
          kind: "manual",
          did: ownerDid,
          repo: { did: ownerDid, name: "widgets", knot: knotHost },
          ref: "refs/heads/main",
          rev: "deadbeef2",
        }),
      });
      expect(manualByCollab.status).toBe(200);

      const manualByOutsider = await h.app.request("/xrpc/org.tangled.event.notifyEvent", {
        method: "POST",
        headers: await h.authHeader(
          h.outsiderKeys.privateKey,
          outsiderDid,
          "org.tangled.event.notifyEvent",
        ),
        body: JSON.stringify({
          kind: "manual",
          did: ownerDid,
          repo: { did: ownerDid, name: "widgets", knot: knotHost },
          ref: "refs/heads/main",
          rev: "deadbeef3",
        }),
      });
      expect(manualByOutsider.status).toBe(403);

      // pull_request without pullRkey must still stay ephemeral_sandboxed
      const prWithoutRkey = await h.app.request("/xrpc/org.tangled.event.notifyEvent", {
        method: "POST",
        headers: await h.authHeader(
          h.knotKeys.privateKey,
          knotDid,
          "org.tangled.event.notifyEvent",
        ),
        body: JSON.stringify({
          kind: "pull_request",
          did: ownerDid,
          repo: { did: ownerDid, name: "widgets", knot: knotHost },
          ref: "refs/pull/99/head",
          rev: "deadbeef-pr-no-rkey",
        }),
      });
      expect(prWithoutRkey.status).toBe(200);
      const prWithoutRkeyId = ((await prWithoutRkey.json()) as { pipelineId: string }).pipelineId;
      const prWithoutRkeyRow = await h.db.first<{ trust_tier: string }>(
        "SELECT trust_tier FROM evaluations WHERE id = ?",
        [prWithoutRkeyId],
      );
      expect(prWithoutRkeyRow?.trust_tier).toBe("ephemeral_sandboxed");
    } finally {
      h.db.close();
    }
  });

  it("handles trigger, query pagination/filtering, >15 build collapse, retry, cancel, approve, and stitched WS logs", async () => {
    const h = await setupHarness();
    try {
      await h.app.request("/xrpc/org.tangled.ci.declareRepo", {
        method: "POST",
        headers: await h.authHeader(h.ownerKeys.privateKey, ownerDid, "org.tangled.ci.declareRepo"),
        body: JSON.stringify({ did: ownerDid, name: "widgets", knot: knotHost }),
      });

      const trigger1 = await h.app.request("/xrpc/org.tangled.ci.triggerPipeline", {
        method: "POST",
        headers: await h.authHeader(
          h.ownerKeys.privateKey,
          ownerDid,
          "org.tangled.ci.triggerPipeline",
        ),
        body: JSON.stringify({
          repo: { did: ownerDid, name: "widgets" },
          workflow: "nix-flake",
          ref: "refs/heads/main",
          rev: "commit-a",
        }),
      });
      expect(trigger1.status).toBe(200);
      const trigger1Body = (await trigger1.json()) as { pipeline: { id: string } };
      const evalId = trigger1Body.pipeline.id;

      const prPush = await h.app.request("/xrpc/org.tangled.event.notifyEvent", {
        method: "POST",
        headers: await h.authHeader(
          h.knotKeys.privateKey,
          knotDid,
          "org.tangled.event.notifyEvent",
        ),
        body: JSON.stringify({
          kind: "pull_request",
          did: ownerDid,
          repo: { did: ownerDid, name: "widgets", knot: knotHost },
          ref: "refs/pull/42/head",
          rev: "commit-pr",
          pullRkey: "pull-42",
        }),
      });
      expect(prPush.status).toBe(200);
      const prEvalId = ((await prPush.json()) as { pipelineId: string }).pipelineId;

      const queryAllRes = await h.app.request(
        `/xrpc/org.tangled.ci.queryPipelines?repo=${encodeURIComponent(`${ownerDid}/widgets`)}&limit=1`,
      );
      expect(queryAllRes.status).toBe(200);
      const page1 = v.parse(spindleQueryPipelinesSchema, await queryAllRes.json());
      expect(h.getCatchupCalls()).toBe(1);
      expect(page1.pipelines).toHaveLength(1);
      expect(page1.cursor).toBeDefined();

      const page2Res = await h.app.request(
        `/xrpc/org.tangled.ci.queryPipelines?repo=${encodeURIComponent(`${ownerDid}/widgets`)}&limit=1&cursor=${encodeURIComponent(page1.cursor!)}`,
      );
      const page2 = v.parse(spindleQueryPipelinesSchema, await page2Res.json());
      expect(page2.pipelines).toHaveLength(1);
      expect(page2.pipelines[0]?.id).not.toBe(page1.pipelines[0]?.id);

      const prQueryRes = await h.app.request(
        `/xrpc/org.tangled.ci.queryPipelines?repo=${encodeURIComponent(`${ownerDid}/widgets`)}&triggers=pull_request`,
      );
      const prQuery = v.parse(spindleQueryPipelinesSchema, await prQueryRes.json());
      expect(prQuery.pipelines.map((p) => p.id)).toEqual([prEvalId]);

      const commitQueryRes = await h.app.request(
        `/xrpc/org.tangled.ci.queryPipelines?commits=commit-a`,
      );
      const commitQuery = v.parse(spindleQueryPipelinesSchema, await commitQueryRes.json());
      expect(commitQuery.pipelines.map((p) => p.id)).toEqual([evalId]);

      const tooManyCommits = Array.from({ length: 51 }, (_, index) => `sha-${index}`).join(",");
      const tooManyCommitsRes = await h.app.request(
        `/xrpc/org.tangled.ci.queryPipelines?commits=${encodeURIComponent(tooManyCommits)}`,
      );
      expect(tooManyCommitsRes.status).toBe(400);

      const evalRow = await h.db.first<{ project_id: string; jobset_id: string }>(
        "SELECT project_id, jobset_id FROM evaluations WHERE id = ?",
        [evalId],
      );
      await upsertBuildPlan(h.db, {
        evaluationId: evalId,
        projectId: evalRow!.project_id,
        jobsetId: evalRow!.jobset_id,
        trustTier: "trusted_only",
        builds: Array.from({ length: 16 }, (_, index) => ({
          attrPath: `packages.pkg-${index}`,
          system: index < 10 ? "x86_64-linux" : "aarch64-darwin",
          drvPath: `/nix/store/pkg-${index}.drv`,
          nixName: `pkg-${index}`,
          outputs: [{ name: "out", outPath: `/nix/store/pkg-${index}` }],
        })),
      });

      const getCollapsedRes = await h.app.request(
        `/xrpc/org.tangled.ci.getPipeline?pipeline=${encodeURIComponent(evalId)}`,
      );
      expect(getCollapsedRes.status).toBe(200);
      const collapsedBody = (await getCollapsedRes.json()) as {
        collapsed: boolean;
        totalBuilds: number;
        detailsUrl: string;
        jobs: Array<{ system: string; name: string; status: string }>;
      };
      v.parse(spindleGetPipelineSchema, collapsedBody);
      expect(collapsedBody.collapsed).toBe(true);
      expect(collapsedBody.totalBuilds).toBe(16);
      expect(collapsedBody.detailsUrl).toBe(`https://${spindleHost}/eval/${evalId}`);
      expect(collapsedBody.jobs.map((job) => job.system)).toEqual([
        "aarch64-darwin",
        "x86_64-linux",
      ]);

      const builds = await listBuildsForEvaluation(h.db, evalId);
      const targetBuild = builds[0]!;
      const attempt1 = await createAttempt(h.db, { buildId: targetBuild.id, providerId: "gha" });
      await appendLogChunk(h.db, {
        buildId: targetBuild.id,
        attemptId: attempt1.id,
        payload: "attempt-1 start\n",
      });

      const nonWs = await h.app.request(
        `/xrpc/org.tangled.ci.subscribePipelineLogs?repo=${encodeURIComponent(`${ownerDid}/widgets`)}&pipeline=${encodeURIComponent(evalId)}`,
      );
      expect(nonWs.status).toBe(426);

      const wsRes = await h.app.request(
        `/xrpc/org.tangled.ci.subscribePipelineLogs?repo=${encodeURIComponent(`${ownerDid}/widgets`)}&pipeline=${encodeURIComponent(evalId)}&workflows=${encodeURIComponent(targetBuild.attrPath)}`,
        { headers: { upgrade: "websocket" } },
      );
      expect(wsRes.status).toBe(101);

      const wsUnfilteredRes = await h.app.request(
        `/xrpc/org.tangled.ci.subscribePipelineLogs?repo=${encodeURIComponent(`${ownerDid}/widgets`)}&pipeline=${encodeURIComponent(evalId)}`,
        { headers: { upgrade: "websocket" } },
      );
      expect(wsUnfilteredRes.status).toBe(101);

      const channelKey = buildPipelineChannelKey(evalId);
      const unfilteredSocket = h.doHarness.getInstance(channelKey).pairs[1]!.server;
      const unfilteredFrames = unfilteredSocket.sent.map(
        (raw) => JSON.parse(raw) as SpindleLogFrame,
      );
      expect(unfilteredFrames[2]?.type).toBe("data");
      if (unfilteredFrames[2]?.type === "data") {
        expect(unfilteredFrames[2].chunk).toBe("attempt-1 start\n");
      }

      await h.doHarness.hub.broadcast(channelKey, {
        type: "data",
        cursor: 99,
        stream: "stdout",
        chunk: "attempt-2 resumed\n",
      });

      const serverSocket = h.doHarness.getInstance(channelKey).pairs[0]!.server;
      const frames = serverSocket.sent.map((raw) => JSON.parse(raw) as SpindleLogFrame);
      expect(frames[0]).toEqual({ type: "control", state: "backfill" });
      expect(frames[1]).toEqual({
        type: "data",
        cursor: 0,
        stream: "system",
        chunk: `Collapsed 16 builds by system. Full details: https://${spindleHost}/eval/${evalId}\n`,
      });
      expect(frames[2]?.type).toBe("data");
      if (frames[2]?.type === "data") {
        expect(frames[2].chunk).toBe("attempt-1 start\n");
      }
      expect(frames[3]?.type).toBe("control");
      expect(frames[4]).toEqual({
        type: "data",
        cursor: 99,
        stream: "stdout",
        chunk: "attempt-2 resumed\n",
      });

      const retryRes = await h.app.request("/xrpc/org.tangled.ci.retryPipeline", {
        method: "POST",
        headers: await h.authHeader(
          h.collaboratorKeys.privateKey,
          collaboratorDid,
          "org.tangled.ci.retryPipeline",
        ),
        body: JSON.stringify({ pipelineId: evalId }),
      });
      expect(retryRes.status).toBe(200);
      const retryBody = (await retryRes.json()) as { pipeline: { id: string }; created: boolean };
      expect(retryBody.created).toBe(true);
      expect(retryBody.pipeline.id).not.toBe(evalId);

      // Collaborator cannot approve fork PRs; owner can, and trustTier remains sandboxed
      const collabApprove = await h.app.request("/xrpc/org.tangled.ci.approvePipeline", {
        method: "POST",
        headers: await h.authHeader(
          h.collaboratorKeys.privateKey,
          collaboratorDid,
          "org.tangled.ci.approvePipeline",
        ),
        body: JSON.stringify({ pipelineId: prEvalId, approved: true }),
      });
      expect(collabApprove.status).toBe(403);

      const ownerApprove = await h.app.request("/xrpc/org.tangled.ci.approvePipeline", {
        method: "POST",
        headers: await h.authHeader(
          h.ownerKeys.privateKey,
          ownerDid,
          "org.tangled.ci.approvePipeline",
        ),
        body: JSON.stringify({ pipelineId: prEvalId, approved: true, comment: "ok to run" }),
      });
      expect(ownerApprove.status).toBe(200);
      expect(h.getApprovedCalls()).toBe(1);
      const prEvalAfter = await h.db.first<{ trust_tier: string }>(
        "SELECT trust_tier FROM evaluations WHERE id = ?",
        [prEvalId],
      );
      expect(prEvalAfter?.trust_tier).toBe("ephemeral_sandboxed");

      const cancelRes = await h.app.request("/xrpc/org.tangled.ci.cancelPipeline", {
        method: "POST",
        headers: await h.authHeader(
          h.ownerKeys.privateKey,
          ownerDid,
          "org.tangled.ci.cancelPipeline",
        ),
        body: JSON.stringify({ pipelineId: evalId, reason: "superseded" }),
      });
      expect(cancelRes.status).toBe(200);
      expect((await cancelRes.json()) as { cancelledBuilds: number }).toMatchObject({
        cancelledBuilds: 16,
      });
      expect(h.getCancelledCalls()).toBe(16);
      const attemptsAfterCancel = await listAttemptsForBuild(h.db, targetBuild.id);
      expect(attemptsAfterCancel[0]?.status).toBe("cancelled");
      expect(serverSocket.closes).toEqual([{ code: 1000, reason: "superseded" }]);
    } finally {
      h.db.close();
    }
  });

  it("accepts only #atproto verification keys, disables redirects, protects private pipelines, and caps workflow filters", async () => {
    clearDidCache();
    const atprotoPair = await generateEs256KeyPair();
    const otherPair = await generateEs256KeyPair();
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    const resolver = createDidResolver({
      plcDirectoryUrl: "https://plc.directory",
      fetchImpl: async (_input, init) => {
        seenRedirects.push(init?.redirect);
        return Response.json({
          id: "did:web:keys.example.com",
          verificationMethod: [
            {
              id: "did:web:keys.example.com#other",
              type: "Multikey",
              controller: "did:web:keys.example.com",
              publicKeyMultibase: otherPair.publicKeyMultibase,
            },
            {
              id: "did:web:keys.example.com#atproto",
              type: "Multikey",
              controller: "did:web:keys.example.com",
              publicKeyMultibase: atprotoPair.publicKeyMultibase,
            },
          ],
        });
      },
    });
    const resolvedKeys = await resolver("did:web:keys.example.com");
    expect(seenRedirects).toEqual(["manual"]);
    expect(resolvedKeys).toHaveLength(1);
    const redirectResolver = createDidResolver({
      plcDirectoryUrl: "https://plc.directory",
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.com/.well-known/did.json" },
        }),
    });
    await expect(redirectResolver("did:web:redirect.example.com")).rejects.toThrow("HTTP 302");
    const atprotoToken = await signEs256Jwt({
      privateKey: atprotoPair.privateKey,
      issuer: "did:web:keys.example.com",
      audience: spindleDid,
      lxm: "org.tangled.ci.getPipeline",
    });
    const otherToken = await signEs256Jwt({
      privateKey: otherPair.privateKey,
      issuer: "did:web:keys.example.com",
      audience: spindleDid,
      lxm: "org.tangled.ci.getPipeline",
    });
    await expect(
      verifyEs256Jwt({
        token: atprotoToken,
        publicKey: resolvedKeys[0]!,
        expectedIssuer: "did:web:keys.example.com",
        expectedAudience: spindleDid,
        expectedLxm: "org.tangled.ci.getPipeline",
      }),
    ).resolves.toBeTruthy();
    await expect(
      verifyEs256Jwt({
        token: otherToken,
        publicKey: resolvedKeys[0]!,
        expectedIssuer: "did:web:keys.example.com",
        expectedAudience: spindleDid,
        expectedLxm: "org.tangled.ci.getPipeline",
      }),
    ).rejects.toThrow("Invalid ES256 JWT signature");

    const h = await setupHarness();
    try {
      const declareRes = await h.app.request("/xrpc/org.tangled.ci.declareRepo", {
        method: "POST",
        headers: await h.authHeader(h.ownerKeys.privateKey, ownerDid, "org.tangled.ci.declareRepo"),
        body: JSON.stringify({
          did: ownerDid,
          name: "widgets",
          knot: knotHost,
          visibility: "private",
        }),
      });
      expect(declareRes.status).toBe(200);
      await h.db.run("UPDATE projects SET visibility = 'private' WHERE slug = ?", [
        `${ownerDid}/widgets`,
      ]);
      const notifyRes = await h.app.request("/xrpc/org.tangled.event.notifyEvent", {
        method: "POST",
        headers: await h.authHeader(
          h.knotKeys.privateKey,
          knotDid,
          "org.tangled.event.notifyEvent",
        ),
        body: JSON.stringify({
          kind: "push",
          did: ownerDid,
          repo: { did: ownerDid, name: "widgets", knot: knotHost },
          ref: "refs/heads/main",
          rev: "priv-sha-1",
        }),
      });
      const { pipelineId } = (await notifyRes.json()) as { pipelineId: string };

      const unauthQuery = await h.app.request("/xrpc/org.tangled.ci.queryPipelines");
      expect(unauthQuery.status).toBe(200);
      expect(((await unauthQuery.json()) as { pipelines: unknown[] }).pipelines).toEqual([]);

      const unauthGet = await h.app.request(
        `/xrpc/org.tangled.ci.getPipeline?pipeline=${encodeURIComponent(pipelineId)}`,
      );
      expect(unauthGet.status).toBe(401);

      const ownerGet = await h.app.request(
        `/xrpc/org.tangled.ci.getPipeline?pipeline=${encodeURIComponent(pipelineId)}`,
        {
          headers: await h.authHeader(
            h.ownerKeys.privateKey,
            ownerDid,
            "org.tangled.ci.getPipeline",
          ),
        },
      );
      expect(ownerGet.status).toBe(200);

      const tooManyFilters = Array.from({ length: 26 }, (_, i) => `wf-${i}`).join(",");
      const filterRes = await h.app.request(
        `/xrpc/org.tangled.ci.subscribePipelineLogs?repo=${encodeURIComponent(`${ownerDid}/widgets`)}&pipeline=${encodeURIComponent(pipelineId)}&workflows=${encodeURIComponent(tooManyFilters)}`,
        {
          headers: {
            ...(await h.authHeader(
              h.ownerKeys.privateKey,
              ownerDid,
              "org.tangled.ci.subscribePipelineLogs",
            )),
            upgrade: "websocket",
          },
        },
      );
      expect(filterRes.status).toBe(400);

      // Authenticated queryPipelines evaluates the (limit + 1)-th row instead of skipping it across private rows
      const otherPrivate = await upsertProject(h.db, {
        slug: "did:plc:someoneelse/secret",
        displayName: "secret",
        forge: "tangled",
        repoUrl: "https://knot.example.com/did:plc:someoneelse/secret",
        visibility: "private",
      });
      const otherJobset = await upsertJobset(h.db, { projectId: otherPrivate.id, name: "default" });
      await findOrCreateEvaluation(h.db, {
        projectId: otherPrivate.id,
        jobsetId: otherJobset.id,
        commitSha: "secret-sha-1",
      });
      await h.db.run("UPDATE evaluations SET created_at = ? WHERE project_id = ?", [
        Date.now() + 10_000,
        otherPrivate.id,
      ]);
      const scanRes = await h.app.request("/xrpc/org.tangled.ci.queryPipelines?limit=1", {
        headers: await h.authHeader(
          h.ownerKeys.privateKey,
          ownerDid,
          "org.tangled.ci.queryPipelines",
        ),
      });
      expect(scanRes.status).toBe(200);
      const scanData = (await scanRes.json()) as { pipelines: Array<{ id: string }> };
      expect(scanData.pipelines.map((entry) => entry.id)).toEqual([pipelineId]);
    } finally {
      h.db.close();
    }
  });
});
