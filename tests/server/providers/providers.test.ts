import { describe, expect, it } from "vitest";
import { normalizeExternalApiBaseUrl } from "../../../packages/server/src/http/url.ts";
import { buildCnbInlineYaml } from "../../../packages/server/src/providers/cnb.ts";
import {
  createProviderFromConfig,
  createProviderFromServerConfig,
  ProviderError,
  type ProviderDispatchRequest,
} from "../../../packages/server/src/providers/provider.ts";

const sampleRequest: ProviderDispatchRequest = {
  attemptId: "att-1",
  buildId: "bld-1",
  evaluationId: "eval-1",
  projectSlug: "acme/widgets",
  attrPath: "packages.aarch64-darwin.app",
  system: "aarch64-darwin",
  drvPath: "/nix/store/abc-app.drv",
  gitRef: "refs/heads/main",
  commitSha: "deadbeef",
  trustTier: "trusted_only",
  requiredMemoryMb: 12_288,
  requiredDiskGb: 40,
  requiredTimeoutSec: 1800,
  serverUrl: "https://ci.example.com",
  claimToken: "tok-123",
};

describe("external URL SSRF validation", () => {
  it("rejects insecure schemes, embedded credentials, query strings, and private hosts", () => {
    expect(() => normalizeExternalApiBaseUrl("http://api.example.com", "test")).toThrow();
    expect(() =>
      normalizeExternalApiBaseUrl("https://user:pass@api.example.com", "test"),
    ).toThrow();
    expect(() => normalizeExternalApiBaseUrl("https://api.example.com?x=1", "test")).toThrow();
    expect(() => normalizeExternalApiBaseUrl("https://127.0.0.1", "test")).toThrow();
    expect(() => normalizeExternalApiBaseUrl("https://169.254.169.254", "test")).toThrow();
    expect(() => normalizeExternalApiBaseUrl("https://10.0.0.1", "test")).toThrow();
    expect(() => normalizeExternalApiBaseUrl("https://metadata.google.internal", "test")).toThrow();
    expect(() => normalizeExternalApiBaseUrl("https://[::1]", "test")).toThrow();
    expect(() => normalizeExternalApiBaseUrl("https://[::ffff:127.0.0.1]", "test")).toThrow();
    expect(() => normalizeExternalApiBaseUrl("https://[::ffff:169.254.169.254]", "test")).toThrow();
    expect(
      normalizeExternalApiBaseUrl("http://127.0.0.1:8080/", "local", {
        allowInsecureLocalhost: true,
      }),
    ).toBe("http://127.0.0.1:8080");
  });
});

describe("cloud compute providers", () => {
  it("dispatches and cancels CircleCI pipelines and marks 429 retryable", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const provider = createProviderFromConfig(
      {
        kind: "circleci",
        id: "cci",
        token: "cci-tok",
        projectSlug: "gh/acme/runner",
        definitionId: "def-123",
        runnerBranch: "master",
      },
      async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : undefined;
        calls.push({ url, method, body });
        if (url.endsWith("/pipeline/run")) {
          return new Response(JSON.stringify({ id: "pipe-1", state: "pending" }), { status: 201 });
        }
        if (url.endsWith("/pipeline/pipe-1/workflow")) {
          return new Response(
            JSON.stringify({
              items: [
                { id: "wf-active", status: "running" },
                { id: "wf-done", status: "success" },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ message: "Accepted" }), { status: 202 });
      },
    );

    const dispatched = await provider.dispatch(sampleRequest);
    expect(dispatched.externalRunId).toBe("pipe-1");
    expect(dispatched.runnerName).toBe("circleci:m4pro.medium");
    const runPayload = JSON.parse(calls[0]?.body ?? "{}") as {
      definition_id: string;
      config: unknown;
      checkout: unknown;
      parameters: Record<string, unknown>;
    };
    expect(runPayload.definition_id).toBe("def-123");
    expect(runPayload.config).toEqual({ branch: "master" });
    expect(runPayload.checkout).toEqual({ branch: "master" });
    expect(runPayload.parameters).toEqual({
      unici_dispatch: true,
      unici_resource_class: "m4pro.medium",
      unici_server_url: "https://ci.example.com",
      unici_attempt_id: "att-1",
      unici_claim_token: "tok-123",
      unici_project_slug: "acme/widgets",
      unici_commit_sha: "deadbeef",
      unici_git_ref: "refs/heads/main",
    });

    await provider.cancel("pipe-1");
    expect(calls.some((call) => call.url.endsWith("/workflow/wf-active/cancel"))).toBe(true);
    expect(calls.some((call) => call.url.endsWith("/workflow/wf-done/cancel"))).toBe(false);

    const rateLimited = createProviderFromConfig(
      { kind: "circleci", id: "cci-rl", token: "t", projectSlug: "gh/acme/widgets" },
      async () => new Response("rate limited", { status: 429 }),
    );
    await expect(rateLimited.dispatch(sampleRequest)).rejects.toMatchObject({
      name: "ProviderError",
      httpStatus: 429,
      retryable: true,
    });
  });

  it("dispatches and cancels Codemagic v3 builds with snake_case workflow_id and data.id", async () => {
    const calls: Array<{ url: string; body?: string; token?: string }> = [];
    const provider = createProviderFromConfig(
      {
        kind: "codemagic",
        id: "cm",
        token: "cm-tok",
        appId: "app-42",
        workflowId: "wf-mac",
        runnerBranch: "master",
      },
      async (input, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(input),
          body: typeof init?.body === "string" ? init.body : undefined,
          token: headers.get("x-auth-token") ?? undefined,
        });
        if (String(input).endsWith("/cancel")) {
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({ data: { id: "cm-b-1" } }), { status: 202 });
      },
    );

    const result = await provider.dispatch(sampleRequest);
    expect(result.externalRunId).toBe("cm-b-1");
    expect(calls[0]?.url).toBe("https://codemagic.io/api/v3/apps/app-42/builds");
    expect(calls[0]?.token).toBe("cm-tok");
    const body = JSON.parse(calls[0]?.body ?? "{}") as {
      workflow_id: string;
      branch: string;
      environment: { variables: Record<string, string> };
    };
    expect(body.workflow_id).toBe("wf-mac");
    expect(body.branch).toBe("master");
    expect(Object.keys(body.environment.variables).toSorted()).toEqual([
      "UNICI_ATTEMPT_ID",
      "UNICI_CLAIM_TOKEN",
      "UNICI_COMMIT_SHA",
      "UNICI_GIT_REF",
      "UNICI_PROJECT_SLUG",
      "UNICI_SERVER_URL",
    ]);

    await provider.cancel("cm-b-1");
    expect(calls[1]?.url).toBe("https://codemagic.io/api/v3/builds/cm-b-1/cancel");
  });

  it("dispatches CNB inline YAML with tiered CPU sizing, arm64 tags, no inline claim token, and stops by sn", async () => {
    const linuxReq: ProviderDispatchRequest = {
      ...sampleRequest,
      system: "aarch64-linux",
      requiredMemoryMb: 20_000,
    };
    const preview = buildCnbInlineYaml(linuxReq, {
      id: "cnb",
      token: "t",
      projectSlug: "acme/ci-runner",
    });
    expect(preview.event).toBe("api_trigger_lg");
    expect(preview.cpus).toBe(16);
    expect(preview.yaml).toContain("cnb:arch:arm64:v8");
    expect(preview.yaml).toContain('UNICI_COMMIT_SHA: "deadbeef"');
    expect(preview.yaml).toContain('UNICI_PROJECT_SLUG: "acme/widgets"');
    expect(preview.yaml).not.toContain("UNICI_CLAIM_TOKEN");

    const urls: string[] = [];
    let startBody: Record<string, unknown> | undefined;
    const provider = createProviderFromConfig(
      { id: "cnb", kind: "cnb", token: "cnb-tok", projectSlug: "acme/ci-runner" },
      async (input, init) => {
        urls.push(String(input));
        if (String(input).includes("/-/build/start")) {
          startBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(JSON.stringify({ sn: "cnb-sn-77" }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );

    const res = await provider.dispatch(linuxReq);
    expect(res.externalRunId).toBe("cnb-sn-77");
    expect(startBody?.sha).toBe("deadbeef");
    await provider.cancel("cnb-sn-77");
    expect(urls).toEqual([
      "https://api.cnb.cool/acme/ci-runner/-/build/start",
      "https://api.cnb.cool/acme/ci-runner/-/build/stop/cnb-sn-77",
    ]);
  });

  it("creates providers from server ProviderConfig and rejects 5xx as retryable", async () => {
    const provider = createProviderFromServerConfig(
      {
        id: "cnb-prod",
        kind: "cnb",
        enabled: true,
        trustTiers: ["ephemeral_sandboxed"],
        systems: ["x86_64-linux"],
        projects: [],
        tokenEnv: "CNB_TOKEN",
        metadata: { projectSlug: "acme/runners", priority: "10", maxMemoryMb: "32768" },
      },
      (name) => (name === "CNB_TOKEN" ? "tok" : undefined),
      async () => new Response("boom", { status: 503 }),
    );
    expect(provider.capabilities.priority).toBe(10);
    await expect(
      provider.dispatch({
        ...sampleRequest,
        system: "x86_64-linux",
        trustTier: "ephemeral_sandboxed",
      }),
    ).rejects.toBeInstanceOf(ProviderError);
  });

  it("scopes providers via projects, wildcards, runnerBranch, metadata.projects CSV, and CircleCI gh/github slug inference", () => {
    const inferredGh = createProviderFromServerConfig(
      {
        id: "cci-gh",
        kind: "circleci",
        enabled: true,
        trustTiers: ["trusted_only"],
        systems: ["aarch64-darwin"],
        projects: [],
        tokenEnv: "T",
        metadata: { projectSlug: "gh/Acme/Widgets" },
      },
      () => "tok",
    );
    expect(inferredGh.allowedProjects).toEqual(["acme/widgets"]);

    const inferredGithub = createProviderFromServerConfig(
      {
        id: "cci-github",
        kind: "circleci",
        enabled: true,
        trustTiers: ["trusted_only"],
        systems: ["aarch64-darwin"],
        projects: [],
        tokenEnv: "T",
        metadata: { projectSlug: "github/org/repo" },
      },
      () => "tok",
    );
    expect(inferredGithub.allowedProjects).toEqual(["org/repo"]);

    const wildcardScoped = createProviderFromServerConfig(
      {
        id: "cci-wildcard",
        kind: "circleci",
        enabled: true,
        trustTiers: ["trusted_only"],
        systems: ["aarch64-darwin"],
        projects: ["*"],
        tokenEnv: "T",
        metadata: { projectSlug: "gh/org/runner" },
      },
      () => "tok",
    );
    expect(wildcardScoped.allowedProjects).toBeUndefined();

    const sharedRunnerScoped = createProviderFromServerConfig(
      {
        id: "cci-shared",
        kind: "circleci",
        enabled: true,
        trustTiers: ["trusted_only"],
        systems: ["aarch64-darwin"],
        projects: [],
        tokenEnv: "T",
        metadata: { projectSlug: "gh/org/runner", runnerBranch: "master" },
      },
      () => "tok",
    );
    expect(sharedRunnerScoped.allowedProjects).toBeUndefined();

    const csvScoped = createProviderFromServerConfig(
      {
        id: "cnb-csv",
        kind: "cnb",
        enabled: true,
        trustTiers: ["trusted_only"],
        systems: ["x86_64-linux"],
        projects: [],
        tokenEnv: "T",
        metadata: { projectSlug: "acme/ci", projects: "Acme/One, acme/two" },
      },
      () => "tok",
    );
    expect(csvScoped.allowedProjects).toEqual(["acme/one", "acme/two"]);

    const explicitScoped = createProviderFromServerConfig(
      {
        id: "cm-explicit",
        kind: "codemagic",
        enabled: true,
        trustTiers: ["trusted_only"],
        systems: ["aarch64-darwin"],
        projects: ["Acme/Only"],
        tokenEnv: "T",
        metadata: { appId: "a", workflowId: "w", projects: "ignored/repo" },
      },
      () => "tok",
    );
    expect(explicitScoped.allowedProjects).toEqual(["acme/only"]);
  });
});
