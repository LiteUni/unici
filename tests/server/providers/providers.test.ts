import { describe, expect, it } from "vitest";
import { normalizeExternalApiBaseUrl } from "../../../src/server/http/url.ts";
import { buildCirrusInlineYaml } from "../../../src/server/providers/cirrus.ts";
import { buildCnbInlineYaml } from "../../../src/server/providers/cnb.ts";
import {
  createProviderFromConfig,
  createProviderFromServerConfig,
  ProviderError,
  type ProviderDispatchRequest,
} from "../../../src/server/providers/provider.ts";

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
        projectSlug: "gh/acme/widgets",
        definitionId: "def-123",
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
      parameters: Record<string, unknown>;
    };
    expect(runPayload.definition_id).toBe("def-123");
    expect(runPayload.parameters.unici_dispatch).toBe(true);
    expect(runPayload.parameters.unici_server_url).toBe("https://ci.example.com");
    expect(runPayload.parameters.unici_attempt_id).toBe("att-1");
    expect(runPayload.parameters.unici_claim_token).toBe("tok-123");
    expect(runPayload.parameters.unici_commit_sha).toBe("deadbeef");
    expect((runPayload as { checkout?: unknown }).checkout).toEqual({ sha: "deadbeef" });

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

  it("generates injection-safe Cirrus inline YAML and aborts active tasks", async () => {
    const yaml = buildCirrusInlineYaml(
      { ...sampleRequest, claimToken: 'tok"\n  evil: true' },
      { id: "cirrus", token: "t", repositoryId: "repo-1" },
    );
    expect(yaml).toContain('UNICI_CLAIM_TOKEN: "tok\\"\\n  evil: true"');
    expect(yaml).toContain('UNICI_COMMIT_SHA: "deadbeef"');
    expect(yaml).toContain('UNICI_GIT_REF: "refs/heads/main"');
    expect(yaml).toContain('UNICI_PROJECT_SLUG: "acme/widgets"');
    expect(yaml).toContain("git checkout --detach");
    expect(yaml).toContain("https://install.determinate.systems/nix");
    expect(yaml).toContain("nix-daemon.sh");
    expect(yaml).toContain("macos_instance:");

    const calls: string[] = [];
    const provider = createProviderFromConfig(
      { kind: "cirrus", id: "cirrus", token: "cirrus-tok", repositoryId: "repo-1" },
      async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { query: string };
        calls.push(body.query);
        if (body.query.includes("createBuild")) {
          return new Response(
            JSON.stringify({ data: { createBuild: { build: { id: "cb-9", status: "CREATED" } } } }),
            { status: 200 },
          );
        }
        if (body.query.includes("GetBuildTasks")) {
          return new Response(
            JSON.stringify({
              data: {
                build: {
                  tasks: [
                    { id: "task-run", status: "EXECUTING" },
                    { id: "task-done", status: "COMPLETED" },
                  ],
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ data: { abortTask: { task: { id: "task-run" } } } }), {
          status: 200,
        });
      },
    );

    const dispatched = await provider.dispatch(sampleRequest);
    expect(dispatched.externalRunId).toBe("cb-9");
    await provider.cancel("cb-9");
    expect(calls.filter((q) => q.includes("abortTask"))).toHaveLength(1);
  });

  it("dispatches and cancels Codemagic v3 builds with only the three UNICI env vars", async () => {
    const calls: Array<{ url: string; body?: string; token?: string }> = [];
    const provider = createProviderFromConfig(
      {
        kind: "codemagic",
        id: "cm",
        token: "cm-tok",
        appId: "app-42",
        workflowId: "wf-mac",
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
        return new Response(JSON.stringify({ buildId: "cm-b-1" }), { status: 200 });
      },
    );

    const result = await provider.dispatch(sampleRequest);
    expect(result.externalRunId).toBe("cm-b-1");
    expect(calls[0]?.url).toBe("https://api.codemagic.io/api/v3/apps/app-42/builds");
    expect(calls[0]?.token).toBe("cm-tok");
    const body = JSON.parse(calls[0]?.body ?? "{}") as {
      environment: { variables: Record<string, string> };
    };
    expect(Object.keys(body.environment.variables).toSorted()).toEqual([
      "UNICI_ATTEMPT_ID",
      "UNICI_CLAIM_TOKEN",
      "UNICI_COMMIT_SHA",
      "UNICI_GIT_REF",
      "UNICI_PROJECT_SLUG",
      "UNICI_SERVER_URL",
    ]);

    await provider.cancel("cm-b-1");
    expect(calls[1]?.url).toBe("https://api.codemagic.io/api/v3/builds/cm-b-1/cancel");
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

  it("scopes providers via projects, metadata.projects CSV, and CircleCI gh/github slug inference", () => {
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

    const csvScoped = createProviderFromServerConfig(
      {
        id: "cirrus-csv",
        kind: "cirrus",
        enabled: true,
        trustTiers: ["trusted_only"],
        systems: ["aarch64-darwin"],
        projects: [],
        tokenEnv: "T",
        metadata: { repositoryId: "123", projects: "Acme/One, acme/two" },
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
