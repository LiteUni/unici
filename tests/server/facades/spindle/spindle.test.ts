import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadServerConfig } from "../../../../packages/server/src/config/config.ts";
import { decodeAtprotoEventFrame } from "../../../../packages/server/src/crypto/cbor.ts";
import {
  buildDidWebDocument,
  generateEs256KeyPair,
  signEs256Jwt,
  verifyEs256Jwt,
} from "../../../../packages/server/src/crypto/jwt.ts";
import { decryptSpindleSecret } from "../../../../packages/server/src/crypto/secret-box.ts";
import {
  createNodeSqliteDatabase,
  runMigrations,
} from "../../../../packages/server/src/db/node-sqlite.ts";
import {
  addEvalBinding,
  appendLogChunk,
  createAttempt,
  findOrCreateEvaluation,
  listAttemptsForBuild,
  listBuildsForEvaluation,
  upsertBuildPlan,
  upsertJobset,
  upsertProject,
} from "../../../../packages/server/src/db/repository.ts";
import {
  LogStreamDO,
  createDurableObjectLogStreamHub,
  createDurableObjectLogStreamUpgrade,
  type DurableObjectNamespaceLike,
  type DurableObjectStateLike,
  type WebSocketLike,
} from "../../../../packages/server/src/do/log-stream.ts";
import {
  clearDidCache,
  createDidResolver,
  resolveDidDocumentUrl,
  validateKnotHostOrDid,
  type DidVerificationKey,
} from "../../../../packages/server/src/facades/spindle/auth.ts";
import {
  clearManifestCache,
  resolveRepoFromManifest,
} from "../../../../packages/server/src/facades/spindle/manifest.ts";
import {
  buildPipelineChannelKey,
  type SpindlePipelineView,
  type SpindleWorkflowDefinitionView,
} from "../../../../packages/server/src/facades/spindle/mapping.ts";
import { createSpindleRoutes } from "../../../../packages/server/src/facades/spindle/spindle.ts";
import {
  decodeBase64Url,
  encodeBase58Btc,
  encodeBase64Url,
  encodeJsonBase64Url,
  encodeUtf8,
} from "../../../../packages/shared/src/encoding/encoding.ts";

const spindleHost = "ci.example.com";
const spindleDid = `did:web:${spindleHost}`;
const knotHost = "knot.example.com";
const knotDid = `did:web:${knotHost}`;
const ownerDid = "did:plc:owner12345";
const repoDid = "did:plc:repo98765";
const collaboratorDid = "did:plc:collab67890";
const outsiderDid = "did:plc:outsider999";
const sampleCommit = "a".repeat(40);

class BinaryFakeWebSocket implements WebSocketLike {
  readonly sent: Array<string | Uint8Array> = [];
  readonly closes: Array<{ code?: number | undefined; reason?: string | undefined }> = [];

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason });
  }
}

class BinaryFakeDoState implements DurableObjectStateLike {
  private readonly sockets = new Map<WebSocketLike, Set<string>>();

  acceptWebSocket(ws: WebSocketLike, tags: string[] = []): void {
    this.sockets.set(ws, new Set(tags));
  }

  getWebSockets(tag?: string): WebSocketLike[] {
    if (tag === undefined) {
      return [...this.sockets.keys()];
    }
    return [...this.sockets.entries()].filter(([, tags]) => tags.has(tag)).map(([ws]) => ws);
  }

  setWebSocketAutoResponse(): void {}
}

function createBinaryDoHarness() {
  const instances = new Map<
    string,
    {
      state: BinaryFakeDoState;
      doInstance: LogStreamDO;
      pairs: Array<{ client: BinaryFakeWebSocket; server: BinaryFakeWebSocket }>;
    }
  >();
  const getInstance = (name: string) => {
    let entry = instances.get(name);
    if (!entry) {
      const state = new BinaryFakeDoState();
      const pairs: Array<{ client: BinaryFakeWebSocket; server: BinaryFakeWebSocket }> = [];
      const doInstance = new LogStreamDO(
        state,
        {},
        {
          createWebSocketPair: () => {
            const client = new BinaryFakeWebSocket();
            const server = new BinaryFakeWebSocket();
            pairs.push({ client, server });
            return { 0: client, 1: server };
          },
          createAutoResponsePair: (request, response) => ({ request, response }),
          createUpgradeResponse: (clientSocket, responseProtocol) => {
            const headers = new Headers();
            if (responseProtocol !== undefined) {
              headers.set("Sec-WebSocket-Protocol", responseProtocol);
            }
            const response = new Response(null, { status: 200, headers });
            Object.defineProperty(response, "status", { value: 101 });
            Object.defineProperty(response, "webSocket", { value: clientSocket });
            return response;
          },
        },
      );
      entry = { state, doInstance, pairs };
      instances.set(name, entry);
    }
    return entry;
  };
  const namespace: DurableObjectNamespaceLike = {
    idFromName: (name) => name,
    get: (id) => ({
      fetch: (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        return getInstance(String(id)).doInstance.fetch(request);
      },
    }),
  };
  return {
    hub: createDurableObjectLogStreamHub(namespace),
    upgrade: createDurableObjectLogStreamUpgrade(namespace),
    getInstance,
  };
}

function createSecp256k1TestIdentity() {
  const pair = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const jwk = pair.publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const xBytes = decodeBase64Url(jwk.x);
  const yBytes = decodeBase64Url(jwk.y);
  const compressed = new Uint8Array(33);
  compressed[0] = (yBytes[31]! & 1) === 1 ? 0x03 : 0x02;
  compressed.set(xBytes, 1);
  const prefixed = new Uint8Array(35);
  prefixed[0] = 0xe7;
  prefixed[1] = 0x01;
  prefixed.set(compressed, 2);
  const publicKeyMultibase = `z${encodeBase58Btc(prefixed)}`;
  const signJwt = (params: {
    issuer: string;
    audience: string;
    lxm: string;
    jti?: string;
    dsaEncoding?: "ieee-p1363" | "der";
  }) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = encodeJsonBase64Url({ alg: "ES256K", typ: "JWT" });
    const payload = encodeJsonBase64Url({
      iss: params.issuer,
      aud: params.audience,
      lxm: params.lxm,
      iat: nowSec,
      exp: nowSec + 60,
      jti: params.jti ?? crypto.randomUUID(),
    });
    const sig = new Uint8Array(
      nodeSign("sha256", encodeUtf8(`${header}.${payload}`), {
        key: pair.privateKey,
        dsaEncoding: params.dsaEncoding ?? "ieee-p1363",
      }),
    );
    return `${header}.${payload}.${encodeBase64Url(sig)}`;
  };
  return { pair, compressed, publicKeyMultibase, signJwt };
}

async function setupHarness(options?: {
  fetchImpl?: typeof fetch;
  allowedOwners?: string;
  privateKeyJwk?: string | null;
  claimSecret?: string | null;
  scheduleBackground?: (promise: Promise<unknown>) => void;
  allowedDids?: string;
}) {
  clearDidCache();
  clearManifestCache();
  const db = createNodeSqliteDatabase(":memory:");
  await runMigrations(db);

  const spindleKeys = await generateEs256KeyPair();
  const knotKeys = await generateEs256KeyPair();
  const ownerKeys = await generateEs256KeyPair();
  const repoSecp = createSecp256k1TestIdentity();
  const collaboratorKeys = await generateEs256KeyPair();
  const outsiderKeys = await generateEs256KeyPair();

  const privateKeyJwk =
    options?.privateKeyJwk === null
      ? undefined
      : (options?.privateKeyJwk ?? JSON.stringify(spindleKeys.privateJwk));
  const config = loadServerConfig({
    UNICI_PUBLIC_BASE_URL: `https://${spindleHost}`,
    UNICI_SPINDLE_ENABLED: "true",
    UNICI_SPINDLE_HOSTNAME: spindleHost,
    UNICI_SPINDLE_DID: spindleDid,
    UNICI_SPINDLE_PRIVATE_KEY_JWK: privateKeyJwk,
    UNICI_SPINDLE_ADMISSION: "allowlist",
    UNICI_SPINDLE_ALLOWED_DIDS: options?.allowedDids ?? ownerDid,
    UNICI_ALLOWED_OWNERS: options?.allowedOwners,
    UNICI_CLAIM_SECRET: options?.claimSecret ?? undefined,
  });

  const keyByDid = new Map<string, DidVerificationKey>([
    [knotDid, { alg: "ES256", key: knotKeys.publicKey }],
    [ownerDid, { alg: "ES256", key: ownerKeys.publicKey }],
    [repoDid, { alg: "ES256K", publicKeyBytes: repoSecp.compressed }],
    [collaboratorDid, { alg: "ES256", key: collaboratorKeys.publicKey }],
    [outsiderDid, { alg: "ES256", key: outsiderKeys.publicKey }],
  ]);

  const doHarness = createBinaryDoHarness();
  const events: string[] = [];
  let catchupCalls = 0;
  let approvedCalls = 0;
  let cancelledCalls = 0;

  const app = createSpindleRoutes({
    db,
    config,
    logStreamHub: doHarness.hub,
    logStreamUpgrade: doHarness.upgrade,
    fetchImpl: options?.fetchImpl,
    scheduleBackground: options?.scheduleBackground,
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
    onCatchupError: () => {},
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

  const repoAuthHeader = (lxm: string, dsaEncoding: "ieee-p1363" | "der" = "ieee-p1363") => {
    const token = repoSecp.signJwt({
      issuer: repoDid,
      audience: spindleDid,
      lxm,
      dsaEncoding,
    });
    return { authorization: `Bearer ${token}`, "content-type": "application/json" };
  };

  return {
    db,
    app,
    config,
    spindleKeys,
    knotKeys,
    ownerKeys,
    repoSecp,
    collaboratorKeys,
    outsiderKeys,
    doHarness,
    authHeader,
    repoAuthHeader,
    events,
    getCatchupCalls: () => catchupCalls,
    getApprovedCalls: () => approvedCalls,
    getCancelledCalls: () => cancelledCalls,
  };
}

describe("spindle auth helpers", () => {
  it("resolves did:key P-256 and secp256k1 multikeys, did:web docs, and rejects SSRF/traversal DIDs", async () => {
    clearDidCache();
    const pair = await generateEs256KeyPair();
    const secp = createSecp256k1TestIdentity();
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
    expect(didKeyKeys[0]?.alg).toBe("ES256");
    if (didKeyKeys[0]?.alg === "ES256") {
      const token = await signEs256Jwt({
        privateKey: pair.privateKey,
        issuer: pair.didKey,
        audience: spindleDid,
        lxm: "org.tangled.event.notifyEvent",
      });
      const verified = await verifyEs256Jwt({
        token,
        publicKey: didKeyKeys[0].key,
        expectedIssuer: pair.didKey,
        expectedAudience: spindleDid,
        expectedLxm: "org.tangled.event.notifyEvent",
      });
      expect(verified.iss).toBe(pair.didKey);
    }

    const secpKeys = await resolver(`did:key:${secp.publicKeyMultibase}`);
    expect(secpKeys).toHaveLength(1);
    expect(secpKeys[0]?.alg).toBe("ES256K");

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

describe("spindle 1.20+ XRPC routes", () => {
  it("sets CORS headers, answers OPTIONS with 204, and serves DID document and fileSource workflow definitions", async () => {
    const h = await setupHarness();
    try {
      const preflight = await h.app.request("/xrpc/org.tangled.ci.queryPipelines", {
        method: "OPTIONS",
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
      expect(preflight.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");
      expect(preflight.headers.get("access-control-allow-headers")).toBe(
        "Authorization, Content-Type",
      );
      expect(preflight.headers.get("access-control-max-age")).toBe("86400");
      expect(preflight.headers.get("vary")).toContain("Origin");

      const didRes = await h.app.request("/.well-known/did.json");
      expect(didRes.status).toBe(200);
      expect(didRes.headers.get("access-control-allow-origin")).toBe("*");
      const didDoc = (await didRes.json()) as { id: string; service: Array<{ type: string }> };
      expect(didDoc.id).toBe(spindleDid);
      expect(didDoc.service[0]?.type).toBe("TangledSpindle");

      const healthRes = await h.app.request("/_health");
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get("access-control-allow-origin")).toBe("*");
      expect((await h.app.request("/xrpc/_health")).status).toBe(200);

      const listRes = await h.app.request(
        `/xrpc/org.tangled.ci.listWorkflowDefinitions?repo=${encodeURIComponent(`${ownerDid}/widgets`)}`,
      );
      expect(listRes.status).toBe(200);
      const list = (await listRes.json()) as { workflows: SpindleWorkflowDefinitionView[] };
      expect(list.workflows[0]).toEqual({
        id: "nix-flake",
        name: "nix-flake",
        triggers: [
          "org.tangled.event.push",
          "org.tangled.event.pullRequest",
          "org.tangled.ci.trigger.manual",
        ],
        source: {
          $type: "org.tangled.ci.defs#fileSource",
          path: ".tangled/workflows/nix-flake.yml",
          commit: "0".repeat(40),
        },
      });

      expect(
        (await h.app.request("/xrpc/org.tangled.ci.listWorkflowDefinitions?repo=bad")).status,
      ).toBe(400);
      expect(
        (await h.app.request("/xrpc/org.tangled.ci.getWorkflowDefinition?workflow=nix-flake"))
          .status,
      ).toBe(200);
      expect(
        (await h.app.request("/xrpc/org.tangled.ci.getWorkflowDefinition?workflow=missing")).status,
      ).toBe(404);
    } finally {
      h.db.close();
    }
  });

  it("auto-links bare repoDid via PDS manifest to an existing GitHub project and supports Tangled 1.20+ payloads with ES256K auth", async () => {
    const manifestFetches: string[] = [];
    const h = await setupHarness({
      allowedOwners: "acme",
      allowedDids: `${ownerDid},${repoDid}`,
      fetchImpl: async (input, init) => {
        const url = String(input);
        manifestFetches.push(url);
        expect(init?.redirect).toBe("manual");
        if (url === `https://plc.directory/${repoDid}`) {
          return Response.json({
            id: repoDid,
            service: [
              {
                id: "#atproto_pds",
                type: "AtprotoPersonalDataServer",
                serviceEndpoint: "https://pds.example.com",
              },
              {
                id: "#tangled_knot",
                type: "TangledKnot",
                serviceEndpoint: knotHost,
              },
            ],
          });
        }
        if (
          url.startsWith("https://pds.example.com/xrpc/com.atproto.repo.getRecord?") &&
          url.includes(`repo=${encodeURIComponent(repoDid)}`)
        ) {
          return Response.json({
            uri: `at://${repoDid}/org.tangled.repo.manifest/self`,
            value: {
              $type: "org.tangled.repo.manifest",
              spindle: spindleDid,
              visibility: "public",
              declaration: {
                owner: ownerDid,
                name: "widgets",
              },
              source: {
                $type: "org.tangled.repo.defs#sourceExternal",
                uri: "https://github.com/acme/widgets",
              },
            },
          });
        }
        if (url.startsWith(`https://${knotHost}/xrpc/org.tangled.repo.branches?`)) {
          return Response.json({
            branches: [{ reference: { name: "main", hash: sampleCommit }, isDefault: true }],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const ghProject = await upsertProject(h.db, {
        slug: "acme/widgets",
        displayName: "acme/widgets",
        forge: "github",
        repoUrl: "https://github.com/acme/widgets",
        visibility: "public",
      });

      // Declare bare repoDid using ES256K DER signature (mintToken identity)
      const declareRes = await h.app.request("/xrpc/org.tangled.ci.declareRepo", {
        method: "POST",
        headers: h.repoAuthHeader("org.tangled.ci.declareRepo", "der"),
        body: JSON.stringify({ repo: repoDid }),
      });
      expect(declareRes.status).toBe(200);
      expect(await declareRes.json()).toEqual({ ok: true });

      const updatedProject = await h.db.first<{ id: string; repo_did: string; knot_did: string }>(
        "SELECT id, repo_did, knot_did FROM projects WHERE id = ?",
        [ghProject.id],
      );
      expect(updatedProject).toEqual({
        id: ghProject.id,
        repo_did: repoDid,
        knot_did: knotDid,
      });

      // Mixed new+legacy payload is rejected instead of silently dropping legacy fields
      const mixedDeclare = await h.app.request("/xrpc/org.tangled.ci.declareRepo", {
        method: "POST",
        headers: h.repoAuthHeader("org.tangled.ci.declareRepo"),
        body: JSON.stringify({ repo: repoDid, did: ownerDid, name: "widgets", knot: knotHost }),
      });
      expect(mixedDeclare.status).toBe(400);

      // listWorkflowDefinitions fetches 40-hex commit from knot branches
      const defsRes = await h.app.request(
        `/xrpc/org.tangled.ci.listWorkflowDefinitions?repo=${encodeURIComponent(repoDid)}`,
      );
      expect(defsRes.status).toBe(200);
      const defs = (await defsRes.json()) as { workflows: SpindleWorkflowDefinitionView[] };
      expect(defs.workflows[0]?.source.commit).toBe(sampleCommit);

      // Manual notifyEvent with Tangled 1.20+ shape returns ci.pipelines: [id]
      const notifyRes = await h.app.request("/xrpc/org.tangled.event.notifyEvent", {
        method: "POST",
        headers: h.repoAuthHeader("org.tangled.event.notifyEvent"),
        body: JSON.stringify({
          repo: repoDid,
          event: {
            $type: "org.tangled.ci.trigger.manual",
            ref: "refs/heads/main",
            commit: sampleCommit,
          },
        }),
      });
      expect(notifyRes.status).toBe(200);
      const notifyBody = (await notifyRes.json()) as {
        ci: { pipelines: string[] };
        pipelineId: string;
        evaluationId: string;
        created: boolean;
      };
      expect(notifyBody.ci.pipelines).toEqual([notifyBody.pipelineId]);
      expect(notifyBody.created).toBe(true);

      // queryPipelines uses NSID triggers and limit=250 and returns repoDid string + total
      const queryRes = await h.app.request(
        `/xrpc/org.tangled.ci.queryPipelines?repo=${encodeURIComponent(repoDid)}&triggers=org.tangled.ci.trigger.manual&limit=250`,
      );
      expect(queryRes.status).toBe(200);
      const queried = (await queryRes.json()) as {
        pipelines: SpindlePipelineView[];
        total: number;
      };
      expect(queried.total).toBe(1);
      expect(queried.pipelines[0]).toMatchObject({
        id: notifyBody.pipelineId,
        repo: repoDid,
        commit: sampleCommit,
        trigger: { $type: "org.tangled.ci.trigger.manual", ref: "refs/heads/main" },
        workflows: [{ id: "nix-flake", status: "pending" }],
      });

      // getPipeline returns the pipeline object at root
      const getRes = await h.app.request(
        `/xrpc/org.tangled.ci.getPipeline?repo=${encodeURIComponent(repoDid)}&pipeline=${encodeURIComponent(notifyBody.pipelineId)}`,
      );
      expect(getRes.status).toBe(200);
      const getBody = (await getRes.json()) as SpindlePipelineView;
      expect(getBody.id).toBe(notifyBody.pipelineId);
      expect(getBody.repo).toBe(repoDid);
      expect(getBody.commit).toBe(sampleCommit);

      // retryPipeline returns pipeline as string ID
      const retryRes = await h.app.request("/xrpc/org.tangled.ci.retryPipeline", {
        method: "POST",
        headers: h.repoAuthHeader("org.tangled.ci.retryPipeline"),
        body: JSON.stringify({ repo: repoDid, pipeline: notifyBody.pipelineId }),
      });
      expect(retryRes.status).toBe(200);
      const retryBody = (await retryRes.json()) as { pipeline: string; created: boolean };
      expect(typeof retryBody.pipeline).toBe("string");
      expect(retryBody.created).toBe(true);

      // approvePipeline defaults approved=true and accepts repoDid mintToken auth
      const approveRes = await h.app.request("/xrpc/org.tangled.ci.approvePipeline", {
        method: "POST",
        headers: h.repoAuthHeader("org.tangled.ci.approvePipeline"),
        body: JSON.stringify({ repo: repoDid, pipeline: notifyBody.pipelineId }),
      });
      expect(approveRes.status).toBe(200);
      expect(await approveRes.json()).toEqual({
        ok: true,
        pipelineId: notifyBody.pipelineId,
        approved: true,
      });

      // Unknown bare repoDid negative-caches 404 lookups for 30s
      const beforeUnknownFetches = manifestFetches.length;
      const missing1 = await h.app.request(
        "/xrpc/org.tangled.ci.queryPipelines?repo=did:plc:missingrepo",
      );
      expect(missing1.status).toBe(404);
      const afterFirstMissing = manifestFetches.length;
      const missing2 = await h.app.request(
        "/xrpc/org.tangled.ci.queryPipelines?repo=did:plc:missingrepo",
      );
      expect(missing2.status).toBe(404);
      expect(manifestFetches.length).toBe(afterFirstMissing);
      expect(afterFirstMissing).toBeGreaterThan(beforeUnknownFetches);
    } finally {
      h.db.close();
    }
  });

  it("manages encrypted repo secrets with AAD, auth, metadata-only listing, 100-secret cap, and 503 when unconfigured", async () => {
    const h = await setupHarness();
    try {
      await upsertProject(h.db, {
        slug: `${ownerDid}/widgets`,
        displayName: "widgets",
        forge: "tangled",
        repoUrl: `https://${knotHost}/${repoDid}/widgets`,
      });
      await h.db.run("UPDATE projects SET repo_did = ?, knot_did = ? WHERE slug = ?", [
        repoDid,
        knotDid,
        `${ownerDid}/widgets`,
      ]);

      // Outsider and collaborator cannot manage secrets
      const unauthList = await h.app.request(
        `/xrpc/org.tangled.secret.listSecrets?repo=${encodeURIComponent(repoDid)}`,
      );
      expect(unauthList.status).toBe(401);

      const collabAdd = await h.app.request("/xrpc/org.tangled.secret.addSecret", {
        method: "POST",
        headers: await h.authHeader(
          h.collaboratorKeys.privateKey,
          collaboratorDid,
          "org.tangled.secret.addSecret",
        ),
        body: JSON.stringify({ repo: repoDid, key: "API_KEY", value: "shh" }),
      });
      expect(collabAdd.status).toBe(403);

      // Repo mintToken (ES256K) can add, list metadata only, overwrite, and remove
      const addRes = await h.app.request("/xrpc/org.tangled.secret.addSecret", {
        method: "POST",
        headers: h.repoAuthHeader("org.tangled.secret.addSecret"),
        body: JSON.stringify({ repo: repoDid, key: "API_KEY", value: "secret-123" }),
      });
      expect(addRes.status).toBe(200);

      const stored = await h.db.first<{ ciphertext: Uint8Array; iv: Uint8Array }>(
        "SELECT ciphertext, iv FROM spindle_secrets WHERE repo_did = ? AND secret_key = ?",
        [repoDid, "API_KEY"],
      );
      expect(stored).not.toBeNull();
      const decrypted = await decryptSpindleSecret({
        masterSecret: h.config.spindle.privateKeyJwk!,
        repoDid,
        secretKey: "API_KEY",
        ciphertext: stored!.ciphertext,
        iv: stored!.iv,
      });
      expect(decrypted).toBe("secret-123");

      const listRes = await h.app.request(
        `/xrpc/org.tangled.secret.listSecrets?repo=${encodeURIComponent(repoDid)}`,
        { headers: h.repoAuthHeader("org.tangled.secret.listSecrets") },
      );
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { secrets: Array<Record<string, unknown>> };
      expect(listed.secrets).toHaveLength(1);
      expect(listed.secrets[0]).toMatchObject({
        repo: repoDid,
        key: "API_KEY",
        createdBy: repoDid,
      });
      expect(listed.secrets[0]).not.toHaveProperty("ciphertext");
      expect(listed.secrets[0]).not.toHaveProperty("iv");
      expect(listed.secrets[0]).not.toHaveProperty("value");

      // Cap at 100 distinct secrets per repo while allowing overwrite of existing key
      for (let i = 1; i < 100; i += 1) {
        await h.db.run(
          "INSERT INTO spindle_secrets (repo_did, secret_key, ciphertext, iv, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          [repoDid, `KEY_${i}`, new Uint8Array([1]), new Uint8Array(12), repoDid, Date.now()],
        );
      }
      const capRes = await h.app.request("/xrpc/org.tangled.secret.addSecret", {
        method: "POST",
        headers: h.repoAuthHeader("org.tangled.secret.addSecret"),
        body: JSON.stringify({ repo: repoDid, key: "OVER_LIMIT", value: "nope" }),
      });
      expect(capRes.status).toBe(400);

      const overwriteRes = await h.app.request("/xrpc/org.tangled.secret.addSecret", {
        method: "POST",
        headers: h.repoAuthHeader("org.tangled.secret.addSecret"),
        body: JSON.stringify({ repo: repoDid, key: "API_KEY", value: "updated" }),
      });
      expect(overwriteRes.status).toBe(200);

      const removeRes = await h.app.request("/xrpc/org.tangled.secret.removeSecret", {
        method: "POST",
        headers: h.repoAuthHeader("org.tangled.secret.removeSecret"),
        body: JSON.stringify({ repo: repoDid, key: "API_KEY" }),
      });
      expect(removeRes.status).toBe(200);
      expect(await removeRes.json()).toEqual({ ok: true, deleted: true });
    } finally {
      h.db.close();
    }

    // 503 when neither privateKeyJwk nor claimSecret is configured
    const unconfigured = await setupHarness({ privateKeyJwk: null, claimSecret: null });
    try {
      const res = await unconfigured.app.request(
        `/xrpc/org.tangled.secret.listSecrets?repo=${encodeURIComponent(repoDid)}`,
      );
      expect(res.status).toBe(503);
    } finally {
      unconfigured.db.close();
    }
  });

  it("handles DAG-CBOR log streaming, Sec-WebSocket-Protocol auth without echoing JWT, private 404s, and >15 build collapse", async () => {
    const scheduled: Promise<unknown>[] = [];
    const h = await setupHarness({
      scheduleBackground: (promise) => {
        scheduled.push(promise);
      },
    });
    try {
      await h.app.request("/xrpc/org.tangled.ci.declareRepo", {
        method: "POST",
        headers: await h.authHeader(h.ownerKeys.privateKey, ownerDid, "org.tangled.ci.declareRepo"),
        body: JSON.stringify({ did: ownerDid, name: "widgets", knot: knotHost }),
      });
      await h.db.run("UPDATE projects SET repo_did = ? WHERE slug = ?", [
        repoDid,
        `${ownerDid}/widgets`,
      ]);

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
          rev: "commit-a",
        }),
      });
      const evalId = ((await push1.json()) as { pipelineId: string }).pipelineId;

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
          attrPath: `packages/pkg-${index}`,
          system: index < 10 ? "x86_64-linux" : "aarch64-darwin",
          drvPath: `/nix/store/pkg-${index}.drv`,
          nixName: `pkg-${index}`,
          outputs: [{ name: "out", outPath: `/nix/store/pkg-${index}` }],
        })),
      });

      // queryPipelines uses non-blocking scheduleBackground and SQL-collapses >15 builds
      const queryRes = await h.app.request(
        `/xrpc/org.tangled.ci.queryPipelines?repo=${encodeURIComponent(repoDid)}`,
      );
      expect(queryRes.status).toBe(200);
      const queriedCollapsed = (await queryRes.json()) as {
        pipelines: SpindlePipelineView[];
        total: number;
      };
      expect(queriedCollapsed.pipelines[0]?.workflows.map((w) => w.id)).toEqual([
        "aarch64-darwin",
        "x86_64-linux",
      ]);
      expect(scheduled).toHaveLength(1);
      await Promise.all(scheduled);
      expect(h.getCatchupCalls()).toBe(1);

      const getCollapsedRes = await h.app.request(
        `/xrpc/org.tangled.ci.getPipeline?repo=${encodeURIComponent(repoDid)}&pipeline=${encodeURIComponent(evalId)}`,
      );
      const collapsed = (await getCollapsedRes.json()) as SpindlePipelineView;
      expect(collapsed.workflows.map((w) => w.id)).toEqual(["aarch64-darwin", "x86_64-linux"]);

      const builds = await listBuildsForEvaluation(h.db, evalId);
      const targetBuild = builds.find((build) => build.system === "x86_64-linux")!;
      const attempt1 = await createAttempt(h.db, { buildId: targetBuild.id, providerId: "gha" });
      await appendLogChunk(h.db, {
        buildId: targetBuild.id,
        attemptId: attempt1.id,
        payload: "attempt-1 start\n",
      });

      // Private repo unauthenticated reads MUST return 404 RepoNotFound
      await h.db.run("UPDATE projects SET visibility = 'private' WHERE slug = ?", [
        `${ownerDid}/widgets`,
      ]);
      const unauthQuery = await h.app.request(
        `/xrpc/org.tangled.ci.queryPipelines?repo=${encodeURIComponent(repoDid)}`,
      );
      expect(unauthQuery.status).toBe(404);
      expect(await unauthQuery.json()).toEqual({
        error: "RepoNotFound",
        message: "Repository not found",
      });
      const unauthGet = await h.app.request(
        `/xrpc/org.tangled.ci.getPipeline?pipeline=${encodeURIComponent(evalId)}`,
      );
      expect(unauthGet.status).toBe(404);
      const unauthWs = await h.app.request(
        `/xrpc/org.tangled.ci.subscribePipelineLogs?repo=${encodeURIComponent(repoDid)}&pipeline=${encodeURIComponent(evalId)}`,
        { headers: { upgrade: "websocket" } },
      );
      expect(unauthWs.status).toBe(404);

      // WebSocket subprotocol auth verifies JWT and echoes ONLY tangled.token
      const wsJwt = h.repoSecp.signJwt({
        issuer: repoDid,
        audience: spindleDid,
        lxm: "org.tangled.ci.subscribePipelineLogs",
      });
      const wsRes = await h.app.request(
        `/xrpc/org.tangled.ci.subscribePipelineLogs?repo=${encodeURIComponent(repoDid)}&pipeline=${encodeURIComponent(evalId)}&workflows=x86_64-linux`,
        {
          headers: {
            upgrade: "websocket",
            "sec-websocket-protocol": `tangled.token, ${wsJwt}`,
          },
        },
      );
      expect(wsRes.status).toBe(101);
      expect(wsRes.headers.get("sec-websocket-protocol")).toBe("tangled.token");
      expect(wsRes.headers.get("sec-websocket-protocol")).not.toContain(wsJwt);

      const channelKey = buildPipelineChannelKey(evalId);
      const serverSocket = h.doHarness.getInstance(channelKey).pairs[0]!.server;
      const decoded = serverSocket.sent.map((entry) => {
        expect(entry).toBeInstanceOf(Uint8Array);
        return decodeAtprotoEventFrame(entry as Uint8Array);
      });
      // First four frames are step 0 system summary step (start, counts, link, end)
      expect(decoded[0]?.header).toEqual({ op: 1, t: "#control" });
      expect(decoded[0]?.body).toMatchObject({
        workflow: "x86_64-linux",
        step: 0,
        status: "start",
        kind: "system",
        content: "Evaluation summary (10 of 16 derivations)",
      });
      expect(decoded[1]?.header).toEqual({ op: 1, t: "#data" });
      expect(decoded[1]?.body).toMatchObject({
        step: 0,
        stream: "stdout",
        content: "Succeeded: 0 | Cached: 0 | Failed: 0 | Active: 10",
      });
      expect(decoded[2]?.body).toMatchObject({
        step: 0,
        stream: "stdout",
        content: `Full evaluation matrix: https://${spindleHost}/eval/${evalId}`,
      });
      expect(decoded[3]?.body).toMatchObject({
        step: 0,
        status: "end",
        content: "Evaluation summary (10 of 16 derivations)",
        outcome: "success",
      });

      const logFrame = decoded.find(
        (frame) => frame.header.t === "#data" && frame.body.content === "attempt-1 start",
      );
      expect(logFrame).toBeDefined();
      expect(logFrame?.body.stream).toBe("stdout");
      expect(Number(logFrame?.body.step)).toBeGreaterThanOrEqual(1);

      // Every #control frame carries a non-empty step name and valid outcome enum
      for (const frame of decoded) {
        if (frame.header.t === "#control") {
          expect(typeof frame.body.content).toBe("string");
          expect(String(frame.body.content).length).toBeGreaterThan(0);
          if (frame.body.status === "end") {
            expect(["success", "failed"]).toContain(frame.body.outcome);
          }
        }
      }

      // Live broadcast arrives as per-line binary DAG-CBOR
      await h.doHarness.hub.broadcast(channelKey, {
        type: "data",
        cursor: 99,
        stream: "stdout",
        chunk: "live-line\n",
      });
      const liveFrame = decodeAtprotoEventFrame(
        serverSocket.sent[serverSocket.sent.length - 1] as Uint8Array,
      );
      expect(liveFrame.header).toEqual({ op: 1, t: "#data" });
      expect(liveFrame.body).toMatchObject({ content: "live-line", stream: "stdout" });

      const cancelRes = await h.app.request("/xrpc/org.tangled.ci.cancelPipeline", {
        method: "POST",
        headers: await h.authHeader(
          h.ownerKeys.privateKey,
          ownerDid,
          "org.tangled.ci.cancelPipeline",
        ),
        body: JSON.stringify({ repo: repoDid, pipeline: evalId, reason: "superseded" }),
      });
      expect(cancelRes.status).toBe(200);
      expect(h.getCancelledCalls()).toBe(16);
      const attemptsAfterCancel = await listAttemptsForBuild(h.db, targetBuild.id);
      expect(attemptsAfterCancel[0]?.status).toBe("cancelled");
      expect(serverSocket.closes).toEqual([{ code: 1000, reason: "superseded" }]);
    } finally {
      h.db.close();
    }
  });

  it("admits allowlisted Tangled owner repos only when owner PDS declares the repo DID", async () => {
    clearDidCache();
    clearManifestCache();
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const config = loadServerConfig({
        UNICI_PUBLIC_BASE_URL: `https://${spindleHost}`,
        UNICI_SPINDLE_ENABLED: "true",
        UNICI_SPINDLE_HOSTNAME: spindleHost,
        UNICI_SPINDLE_ADMISSION: "allowlist",
        UNICI_SPINDLE_ALLOWED_DIDS: ownerDid,
      });
      let ownerDeclarations: Array<{ value: { repo: string } }> = [];
      let listRecordsCalls = 0;
      const siblingRepoDid = "did:plc:sibling54321";
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (
          url === `https://plc.directory/${repoDid}` ||
          url === `https://plc.directory/${siblingRepoDid}`
        ) {
          return Response.json({
            id: url.slice("https://plc.directory/".length),
            service: [
              {
                id: "#atproto_pds",
                type: "AtprotoPersonalDataServer",
                serviceEndpoint: "https://repo-pds.example.com",
              },
            ],
          });
        }
        if (url.startsWith("https://repo-pds.example.com/xrpc/com.atproto.repo.getRecord")) {
          const isSibling = url.includes(encodeURIComponent(siblingRepoDid));
          return Response.json({
            value: {
              $type: "org.tangled.repo.manifest",
              spindle: spindleDid,
              visibility: "public",
              declaration: { owner: ownerDid, name: isSibling ? "sibling" : "widgets" },
            },
          });
        }
        if (url === `https://plc.directory/${ownerDid}`) {
          return Response.json({
            id: ownerDid,
            service: [
              {
                id: "#atproto_pds",
                type: "AtprotoPersonalDataServer",
                serviceEndpoint: "https://owner-pds.example.com",
              },
            ],
          });
        }
        if (url.startsWith("https://owner-pds.example.com/xrpc/com.atproto.repo.listRecords")) {
          listRecordsCalls += 1;
          return Response.json({ records: ownerDeclarations });
        }
        return new Response("Not Found", { status: 404 });
      };

      const rejected = await resolveRepoFromManifest({
        db,
        config,
        repoDid,
        spindleDid,
        spindleHostname: spindleHost,
        fetchImpl,
      });
      expect(rejected).toBeNull();
      expect(listRecordsCalls).toBe(1);

      // Cached miss avoids re-querying owner PDS within the negative TTL window
      expect(
        await resolveRepoFromManifest({
          db,
          config,
          repoDid,
          spindleDid,
          spindleHostname: spindleHost,
          fetchImpl,
        }),
      ).toBeNull();
      expect(listRecordsCalls).toBe(1);

      clearManifestCache();
      ownerDeclarations = [{ value: { repo: repoDid } }, { value: { repo: siblingRepoDid } }];
      const admitted = await resolveRepoFromManifest({
        db,
        config,
        repoDid,
        spindleDid,
        spindleHostname: spindleHost,
        fetchImpl,
      });
      expect(admitted?.repoDid).toBe(repoDid);
      expect(admitted?.ownerDid).toBe(ownerDid);

      // Sibling repo declared in the same owner listing reuses the cached owner page
      const sibling = await resolveRepoFromManifest({
        db,
        config,
        repoDid: siblingRepoDid,
        spindleDid,
        spindleHostname: spindleHost,
        fetchImpl,
      });
      expect(sibling?.repoDid).toBe(siblingRepoDid);
      expect(listRecordsCalls).toBe(2);
    } finally {
      db.close();
    }
  });

  it("emits rich per-step frames, hydrated GHA steps, multi-attempt retries, cached summaries, and failed workflow errors", async () => {
    const h = await setupHarness();
    try {
      const project = await upsertProject(h.db, {
        slug: `${ownerDid}/widgets`,
        displayName: "widgets",
        forge: "tangled",
        repoUrl: `https://${knotHost}/${ownerDid}/widgets`,
        visibility: "public",
      });
      await h.db.run("UPDATE projects SET repo_did = ? WHERE id = ?", [repoDid, project.id]);
      const jobset = await upsertJobset(h.db, {
        projectId: project.id,
        name: "main",
        branch: "main",
      });
      const now = Date.now();
      const { evaluation } = await findOrCreateEvaluation(h.db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: "b".repeat(40),
        gitRef: "refs/heads/main",
      });
      await addEvalBinding(h.db, {
        evaluationId: evaluation.id,
        platform: "github",
        repoFullName: "acme/widgets",
        workflowRunId: "555001",
      });
      const builds = await upsertBuildPlan(h.db, {
        evaluationId: evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier: "trusted_only",
        builds: [
          {
            attrPath: "tests",
            system: "x86_64-linux",
            drvPath: "job:gha:555001:1:tests",
            nixName: "tests",
            outputs: [],
          },
          {
            attrPath: "packages.x86_64-linux.cli",
            system: "x86_64-linux",
            drvPath: "/nix/store/aaa-cli-1.0.drv",
            nixName: "cli-1.0",
            isCached: true,
            outputs: [{ name: "out", outPath: "/nix/store/aaa-cli-1.0" }],
          },
          {
            attrPath: "packages.aarch64-darwin.app",
            system: "aarch64-darwin",
            drvPath: "/nix/store/bbb-app-2.0.drv",
            nixName: "app-2.0",
            outputs: [{ name: "out", outPath: "/nix/store/bbb-app-2.0" }],
          },
        ],
      });
      const ghaBuild = builds.find((build) => build.attrPath === "tests")!;
      const macBuild = builds.find((build) => build.attrPath === "packages.aarch64-darwin.app")!;

      const a1 = await createAttempt(h.db, { buildId: macBuild.id, providerId: "gha" });
      await h.db.run(
        "UPDATE attempts SET status = 'infra_error', failure_kind = 'runner_not_acquired', failure_message = 'No macOS runner', runner_name = 'macos-15', finished_at = ? WHERE id = ?",
        [now + 1000, a1.id],
      );
      const a2 = await createAttempt(h.db, { buildId: macBuild.id, providerId: "circleci" });
      await h.db.run(
        "UPDATE attempts SET status = 'build_error', failure_kind = 'drv_failed', failure_message = 'swiftc exited 1', runner_name = 'm4pro.medium', finished_at = ? WHERE id = ?",
        [now + 2000, a2.id],
      );
      await appendLogChunk(h.db, {
        buildId: macBuild.id,
        attemptId: a2.id,
        stream: "stderr",
        payload: "error: missing symbol\nline two\n",
      });
      await h.db.run("UPDATE builds SET status = 'failed_build', finished_at = ? WHERE id = ?", [
        now + 2000,
        macBuild.id,
      ]);
      await h.db.run("UPDATE builds SET status = 'succeeded', finished_at = ? WHERE id = ?", [
        now + 1000,
        ghaBuild.id,
      ]);
      await h.db.run("UPDATE evaluations SET status = 'failed', finished_at = ? WHERE id = ?", [
        now + 2000,
        evaluation.id,
      ]);

      // Build a dedicated app with hydrateGitHubJob wired
      const richApp = createSpindleRoutes({
        db: h.db,
        config: loadServerConfig({
          UNICI_PUBLIC_BASE_URL: `https://${spindleHost}`,
          UNICI_SPINDLE_ENABLED: "true",
          UNICI_SPINDLE_HOSTNAME: spindleHost,
          UNICI_SPINDLE_ADMISSION: "allowlist",
          UNICI_SPINDLE_ALLOWED_DIDS: ownerDid,
        }),
        logStreamHub: h.doHarness.hub,
        logStreamUpgrade: h.doHarness.upgrade,
        hydrateGitHubJob: async ({ build }) =>
          build.id === ghaBuild.id
            ? {
                jobId: 901,
                jobName: "Test flake",
                htmlUrl: "https://github.com/acme/widgets/actions/runs/555001/job/901",
                runnerName: "ubuntu-latest",
                status: "completed",
                conclusion: "success",
                steps: [
                  {
                    name: "Set up job",
                    kind: "system",
                    status: "completed",
                    outcome: "success",
                    startedAtIso: new Date(now).toISOString(),
                    finishedAtIso: new Date(now + 100).toISOString(),
                    lines: [
                      {
                        content: "Current runner version: '2.320.0'",
                        stream: "stdout",
                        timeIso: new Date(now).toISOString(),
                      },
                    ],
                  },
                  {
                    name: "Check flake",
                    kind: "user",
                    command: "nix flake check",
                    status: "completed",
                    outcome: "success",
                    startedAtIso: new Date(now + 100).toISOString(),
                    finishedAtIso: new Date(now + 900).toISOString(),
                    lines: [
                      {
                        content: "\x1b[32mall checks passed\x1b[0m",
                        stream: "stdout",
                        timeIso: new Date(now + 500).toISOString(),
                      },
                    ],
                  },
                ],
              }
            : null,
      });

      const pipelineRes = await richApp.request(
        `/xrpc/org.tangled.ci.getPipeline?repo=${encodeURIComponent(repoDid)}&pipeline=${encodeURIComponent(evaluation.id)}`,
      );
      expect(pipelineRes.status).toBe(200);
      const pipelineView = (await pipelineRes.json()) as SpindlePipelineView;
      const failedWorkflow = pipelineView.workflows.find(
        (wf) => wf.id === "packages.aarch64-darwin.app",
      );
      expect(failedWorkflow?.status).toBe("failed");
      expect(failedWorkflow?.error).toBe("swiftc exited 1");

      const queryRes = await richApp.request(
        `/xrpc/org.tangled.ci.queryPipelines?repo=${encodeURIComponent(repoDid)}`,
      );
      const queryJson = (await queryRes.json()) as { pipelines: SpindlePipelineView[] };
      expect(
        queryJson.pipelines[0]?.workflows.find((wf) => wf.id === "packages.aarch64-darwin.app")
          ?.error,
      ).toBe("swiftc exited 1");

      const wsRes = await richApp.request(
        `/xrpc/org.tangled.ci.subscribePipelineLogs?repo=${encodeURIComponent(repoDid)}&pipeline=${encodeURIComponent(evaluation.id)}`,
        { headers: { upgrade: "websocket" } },
      );
      expect(wsRes.status).toBe(101);
      const channelKey = buildPipelineChannelKey(evaluation.id);
      const frames = h.doHarness
        .getInstance(channelKey)
        .pairs[0]!.server.sent.map((entry: string | Uint8Array) =>
          decodeAtprotoEventFrame(entry as Uint8Array),
        );

      // Hydrated GitHub Actions steps appear with real names and command
      const checkStart = frames.find(
        (frame) =>
          frame.header.t === "#control" &&
          frame.body.workflow === "tests" &&
          frame.body.content === "Check flake" &&
          frame.body.status === "start",
      );
      expect(checkStart?.body).toMatchObject({
        step: 2,
        kind: "user",
        command: "nix flake check",
      });
      expect(
        frames.some(
          (frame) =>
            frame.header.t === "#data" &&
            frame.body.workflow === "tests" &&
            frame.body.content === "\x1b[32mall checks passed\x1b[0m" &&
            frame.body.stream === "stdout",
        ),
      ).toBe(true);

      // Cached derivation emits non-empty summary with realized store path and step 1 per workflow
      const cachedStart = frames.find(
        (frame) =>
          frame.header.t === "#control" &&
          frame.body.workflow === "packages.x86_64-linux.cli" &&
          frame.body.status === "start",
      );
      expect(cachedStart?.body).toMatchObject({
        step: 1,
        content: "Substitute cli-1.0 (x86_64-linux)",
        command: "nix build '/nix/store/aaa-cli-1.0.drv^*'",
      });
      expect(
        frames.some(
          (frame) =>
            frame.header.t === "#data" &&
            frame.body.workflow === "packages.x86_64-linux.cli" &&
            frame.body.content === "Output (out): /nix/store/aaa-cli-1.0",
        ),
      ).toBe(true);

      // Multi-attempt build renders each attempt as its own step with strict outcome: "failed"
      const macEnds = frames.filter(
        (frame) =>
          frame.header.t === "#control" &&
          frame.body.workflow === "packages.aarch64-darwin.app" &&
          frame.body.status === "end",
      );
      expect(macEnds).toHaveLength(2);
      expect(macEnds[0]?.body).toMatchObject({ step: 1, outcome: "failed" });
      expect(String(macEnds[0]?.body.content)).toContain("Attempt #1 · gha / macos-15");
      expect(macEnds[1]?.body).toMatchObject({ step: 2, outcome: "failed" });
      expect(String(macEnds[1]?.body.content)).toContain("Attempt #2 · circleci / m4pro.medium");
      expect(
        frames
          .filter(
            (frame) =>
              frame.header.t === "#data" &&
              frame.body.workflow === "packages.aarch64-darwin.app" &&
              frame.body.step === 2 &&
              frame.body.stream === "stderr",
          )
          .map((frame) => frame.body.content),
      ).toEqual(["error: missing symbol", "line two", "\x1b[31mError: swiftc exited 1\x1b[0m"]);
    } finally {
      h.db.close();
    }
  });
});
