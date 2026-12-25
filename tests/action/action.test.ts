import { describe, expect, it, vi } from "vitest";
import { runActionMain } from "../../action/main.ts";
import { runActionPost } from "../../action/post.ts";
import type { ActionState } from "../../action/common.ts";
import { maxLogChunkBytes, utf8ByteLength } from "../../src/cli/client/reporter.ts";

async function* chunksOf(items: readonly string[]): AsyncGenerator<string> {
  for (const item of items) {
    yield item;
  }
}

describe("GitHub Action main and post", () => {
  it("fetches OIDC JWT, evaluates targets via nix-eval-jobs, posts plan, and writes GITHUB_ENV", async () => {
    const writtenStates = new Map<string, ActionState>();
    const envExports: Record<string, string> = {};
    const outputs: Record<string, string> = {};
    const calls: Array<{ url: string; auth: string | null; body?: Record<string, unknown> }> = [];
    const execMock = vi.fn(async (_command: string, _args: readonly string[]) => ({
      exitCode: 0,
      stdout: JSON.stringify({
        attr: "packages.x86_64-linux.hello",
        system: "x86_64-linux",
        drvPath: "/nix/store/aaa-hello.drv",
        name: "hello-1.0",
        outputs: { out: "/nix/store/bbb-hello" },
        cacheStatus: "notBuilt",
      }),
      stderr: "",
    }));

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const headers = new Headers(init?.headers);
      const urlStr = String(url);
      if (urlStr.startsWith("https://oidc.example.com/token")) {
        expect(new URL(urlStr).searchParams.get("audience")).toBe("https://ci.example.com");
        calls.push({ url: urlStr, auth: headers.get("authorization") });
        return Response.json({ value: "gha-oidc-jwt" });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: urlStr, auth: headers.get("authorization"), body });
      return Response.json({ evaluationId: "eval-99", attemptId: "att-99" });
    });

    const result = await runActionMain({
      env: {
        INPUT_SERVER: "https://ci.example.com/",
        "INPUT_ATTR-ROOTS": "packages.x86_64-linux",
        "INPUT_CACHE-URLS": "https://cache.example.com",
        "INPUT_BUILD-LOG-FILE": "/tmp/build.log",
        GITHUB_REPOSITORY: "acme/widgets",
        GITHUB_SHA: "deadbeef",
        GITHUB_REF: "refs/pull/7/merge",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: "/tmp/event.json",
        GITHUB_RUN_ID: "12345",
        GITHUB_ENV: "/tmp/github-env",
        GITHUB_OUTPUT: "/tmp/github-output",
        RUNNER_TEMP: "/tmp",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.com/token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
      },
      fetchImpl: fetchMock,
      exec: execMock,
      readFileText: async () =>
        JSON.stringify({
          pull_request: { head: { repo: { full_name: "contributor/widgets" } } },
        }),
      writeState: async (path, state) => {
        writtenStates.set(path, state);
      },
      appendEnv: async (_file, entries) => {
        Object.assign(envExports, entries);
      },
      appendOutput: async (_file, entries) => {
        Object.assign(outputs, entries);
      },
      now: () => 1000,
      log: () => {},
    });

    expect(result.evaluationId).toBe("eval-99");
    expect(result.attemptId).toBe("att-99");
    expect(execMock).toHaveBeenCalledWith("nix-eval-jobs", [
      "--check-cache-status",
      "--constituents",
      "--option",
      "allow-import-from-derivation",
      "false",
      "--option",
      "extra-substituters",
      "https://cache.example.com",
      "--flake",
      ".#packages.x86_64-linux",
    ]);

    const planCall = calls.find(
      (entry) => entry.url === "https://ci.example.com/api/v1/ingest/plan",
    );
    expect(planCall?.auth).toBe("Bearer gha-oidc-jwt");
    expect(planCall?.body?.trustTier).toBe("ephemeral_sandboxed");
    expect(planCall?.body?.jobsetName).toBe("pr-7");
    expect(envExports.UNICI_EVAL_ID).toBe("eval-99");
    expect(envExports.UNICI_ATTEMPT_ID).toBe("att-99");
    expect(envExports.UNICI_STATE_FILE).toBe(result.stateFile);
    expect(outputs["evaluation-id"]).toBe("eval-99");
    expect(writtenStates.get(result.stateFile)?.buildLogFile).toBe("/tmp/build.log");
  });

  it("streams bounded build logs and posts classified failure completion in post step", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith("https://oidc.example.com/token")) {
        return Response.json({ value: "fresh-oidc-jwt" });
      }
      requests.push({
        url: urlStr,
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return Response.json({ ok: true });
    });

    const result = await runActionPost({
      env: {
        UNICI_STATE_FILE: "/tmp/state.json",
        "INPUT_JOB-STATUS": "failure",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.com/token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
      },
      fetchImpl: fetchMock,
      readState: async () => ({
        serverUrl: "https://ci.example.com",
        oidcAudience: "https://ci.example.com",
        evaluationId: "eval-99",
        attemptId: "att-99",
        projectSlug: "acme/widgets",
        jobsetName: "main",
        commitSha: "deadbeef",
        buildLogFile: "/tmp/build.log",
        cacheUrls: [],
        createdAt: 1000,
      }),
      openLogStream: () =>
        chunksOf([
          `${"a".repeat(maxLogChunkBytes + 20)}\n`,
          '@nix {"action":"msg","level":0,"msg":"builder for \'/nix/store/x.drv\' failed due to signal 9"}\n',
        ]),
      now: () => 2000,
      log: () => {},
    });

    expect(result.skipped).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.failureKind).toBe("oom");

    const eventRequests = requests.filter((entry) => entry.url.endsWith("/api/v1/ingest/events"));
    expect(eventRequests.length).toBeGreaterThanOrEqual(3);
    for (const req of eventRequests) {
      const events = req.body.events as Array<{ chunk?: string }>;
      if (events[0]?.chunk !== undefined) {
        expect(utf8ByteLength(events[0].chunk)).toBeLessThanOrEqual(maxLogChunkBytes);
      }
    }
    const lastEvent = eventRequests[eventRequests.length - 1]?.body.events as Array<{
      failureKind?: string;
    }>;
    expect(lastEvent[0]?.failureKind).toBe("oom");

    const completeRequest = requests.find((entry) => entry.url.endsWith("/api/v1/ingest/complete"));
    expect(completeRequest?.body).toEqual({
      evaluationId: "eval-99",
      status: "failed",
      evalError: "Job failed (oom)",
      failureKind: "oom",
      finishedAt: 2000,
    });
  });

  it("skips cleanly when UNICI_STATE_FILE is missing", async () => {
    const result = await runActionPost({ env: {}, log: () => {} });
    expect(result).toEqual({ skipped: true });
  });
});
