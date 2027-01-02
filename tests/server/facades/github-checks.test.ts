import { describe, expect, it } from "vitest";
import {
  buildCheckRunPayloads,
  createGitHubAppTokenProvider,
  fetchCheckRunAnnotations,
  projectEvaluationChecks,
} from "../../../packages/server/src/facades/github-checks.ts";
import type { Build } from "../../../packages/shared/src/index.ts";

function makeBuild(index: number, overrides?: Partial<Build>): Build {
  return {
    id: `bld-${index}`,
    evaluationId: "eval-1",
    projectId: "proj-1",
    jobsetId: "js-1",
    attrPath: `packages.item${index}`,
    system: index % 2 === 0 ? "x86_64-linux" : "aarch64-darwin",
    drvPath: `/nix/store/item${index}.drv`,
    nixName: `item-${index}`,
    status: "succeeded",
    trustTier: "trusted_only",
    priority: 100,
    isCached: false,
    dependsOnDrvPaths: [],
    currentAttemptId: null,
    outputs: [],
    createdAt: 0,
    updatedAt: 0,
    finishedAt: 1,
    ...overrides,
  };
}

async function createTestRsaPem(): Promise<string> {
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
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs8))}\n-----END PRIVATE KEY-----`;
}

describe("github checks facade", () => {
  it("caches GitHub App installation tokens and deduplicates concurrent refreshes", async () => {
    const pem = await createTestRsaPem();
    let fetchCount = 0;
    const tokens = createGitHubAppTokenProvider({
      appId: "12345",
      privateKeyPem: pem,
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response(
          JSON.stringify({
            token: "ghs_test_token",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          }),
          { status: 201 },
        );
      },
    });

    const [a, b] = await Promise.all([
      tokens.getInstallationToken("99"),
      tokens.getInstallationToken("99"),
    ]);
    const c = await tokens.getInstallationToken("99");
    expect(a).toBe("ghs_test_token");
    expect(b).toBe("ghs_test_token");
    expect(c).toBe("ghs_test_token");
    expect(fetchCount).toBe(1);
  });

  it("resolves and caches per-repo installation IDs and 404 misses", async () => {
    const pem = await createTestRsaPem();
    const calls: string[] = [];
    const tokens = createGitHubAppTokenProvider({
      appId: "12345",
      privateKeyPem: pem,
      fetchImpl: async (input) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/repos/acme/missing/installation")) {
          return new Response("Not Found", { status: 404 });
        }
        return new Response(JSON.stringify({ id: 777 }), { status: 200 });
      },
    });

    const [first, second] = await Promise.all([
      tokens.resolveRepoInstallationId("Acme/Widgets"),
      tokens.resolveRepoInstallationId("acme/widgets"),
    ]);
    const third = await tokens.resolveRepoInstallationId("acme/widgets");
    expect(first).toBe("777");
    expect(second).toBe("777");
    expect(third).toBe("777");
    expect(await tokens.resolveRepoInstallationId("acme/missing")).toBeNull();
    expect(await tokens.resolveRepoInstallationId("acme/missing")).toBeNull();
    expect(calls).toEqual([
      "https://api.github.com/repos/Acme/Widgets/installation",
      "https://api.github.com/repos/acme/missing/installation",
    ]);
  });

  it("emits individual check runs when <= 15 builds and system summaries when > 15", () => {
    const small = Array.from({ length: 15 }, (_, idx) => makeBuild(idx));
    const individual = buildCheckRunPayloads({
      evaluationId: "eval-1",
      headSha: "sha-1",
      builds: small,
      publicBaseUrl: "https://ci.example.com/",
    });
    expect(individual).toHaveLength(15);
    expect(individual[0]?.details_url).toBe("https://ci.example.com/eval/eval-1");

    const large = Array.from({ length: 16 }, (_, idx) =>
      makeBuild(idx, {
        status: idx === 0 ? "failed_build" : "succeeded",
        attrPath: idx === 0 ? "pkg|pipe" : `pkg.${idx}`,
      }),
    );
    const grouped = buildCheckRunPayloads({
      evaluationId: "eval-1",
      headSha: "sha-1",
      builds: large,
      publicBaseUrl: "https://ci.example.com",
    });
    expect(grouped).toHaveLength(2);
    expect(grouped.map((entry) => entry.name)).toEqual([
      "unici (aarch64-darwin)",
      "unici (x86_64-linux)",
    ]);
    const linux = grouped.find((entry) => entry.name === "unici (x86_64-linux)");
    expect(linux?.conclusion).toBe("failure");
    expect(linux?.details_url).toBe("https://ci.example.com/eval/eval-1");
    expect(linux?.output.text).toContain("pkg\\|pipe");
  });

  it("posts check runs and fetches annotations through GitHub REST API", async () => {
    const created = await projectEvaluationChecks({
      repoFullName: "acme/widgets",
      headSha: "abc",
      evaluationId: "eval-1",
      builds: [makeBuild(0)],
      publicBaseUrl: "https://ci.example.com",
      token: "ghs_tok",
      fetchImpl: async (input) => {
        expect(String(input)).toBe("https://api.github.com/repos/acme/widgets/check-runs");
        return new Response(JSON.stringify({ id: 77, name: "packages.item0 (x86_64-linux)" }), {
          status: 201,
        });
      },
    });
    expect(created).toEqual([{ id: 77, name: "packages.item0 (x86_64-linux)", htmlUrl: null }]);

    const annotations = await fetchCheckRunAnnotations({
      repoFullName: "acme/widgets",
      checkRunId: 77,
      token: "ghs_tok",
      fetchImpl: async (input) => {
        expect(String(input)).toBe(
          "https://api.github.com/repos/acme/widgets/check-runs/77/annotations",
        );
        return new Response(
          JSON.stringify([{ message: "The job was not acquired by Runner of type hosted" }]),
          { status: 200 },
        );
      },
    });
    expect(annotations).toHaveLength(1);
  });

  it("updates existing check runs via PATCH instead of creating duplicates", async () => {
    const requests: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const upsertedIds = new Map<string, number>();
    const updated = await projectEvaluationChecks({
      repoFullName: "acme/widgets",
      headSha: "abc",
      evaluationId: "eval-1",
      builds: [makeBuild(0)],
      publicBaseUrl: "https://ci.example.com",
      token: "ghs_tok",
      existingCheckRunIds: new Map([["bld-0", 77]]),
      onCheckRunUpserted: async (externalId, checkRunId) => {
        upsertedIds.set(externalId, checkRunId);
      },
      fetchImpl: async (input, init) => {
        requests.push({
          url: String(input),
          method: init?.method ?? "GET",
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ id: 77, name: "packages.item0 (x86_64-linux)" }), {
          status: 200,
        });
      },
    });
    expect(updated[0]?.id).toBe(77);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("PATCH");
    expect(requests[0]?.url).toBe("https://api.github.com/repos/acme/widgets/check-runs/77");
    expect(requests[0]?.body.head_sha).toBeUndefined();
    expect(upsertedIds.get("bld-0")).toBe(77);
  });

  it("truncates aggregated check-run output.text below GitHub's 65535-char limit", () => {
    const many = Array.from({ length: 1000 }, (_, idx) =>
      makeBuild(idx, {
        system: "x86_64-linux",
        attrPath: `packages.very-long-attribute-name-${idx}`,
        drvPath: `/nix/store/${"a".repeat(32)}-very-long-derivation-name-${idx}.drv`,
      }),
    );
    const [payload] = buildCheckRunPayloads({
      evaluationId: "eval-huge",
      headSha: "sha-huge",
      builds: many,
      publicBaseUrl: "https://ci.example.com",
    });
    expect(payload?.output.text?.length).toBeLessThan(65_535);
    expect(payload?.output.text).toContain("Truncated ");
    expect(payload?.output.text).toContain("https://ci.example.com/eval/eval-huge");

    // changedBuildIds limits check projection to only the affected build
    const filtered = buildCheckRunPayloads({
      evaluationId: "eval-subset",
      headSha: "sha-subset",
      builds: [makeBuild(0), makeBuild(1), makeBuild(2)],
      publicBaseUrl: "https://ci.example.com",
      changedBuildIds: ["bld-1"],
    });
    expect(filtered.map((entry) => entry.external_id)).toEqual(["bld-1"]);
  });
});
