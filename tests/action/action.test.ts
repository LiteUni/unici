import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { runActionMain } from "../../packages/action/src/main.ts";
import { runActionPost } from "../../packages/action/src/post.ts";
import { runActionStatus } from "../../packages/action/src/status.ts";
import { readActionState, type ActionState } from "../../packages/action/src/common.ts";
import { maxLogChunkBytes, utf8ByteLength } from "../../packages/shared/src/client/reporter.ts";

const execFileAsync = promisify(execFile);

async function* chunksOf(items: readonly string[]): AsyncGenerator<string> {
  for (const item of items) {
    yield item;
  }
}

async function runPlanFailure(planResponse: Response) {
  return runActionMain({
    env: {
      INPUT_SERVER: "https://ci.example.com",
      INPUT_MODE: "job",
      "INPUT_JOB-NAME": "tests",
      GITHUB_REPOSITORY: "acme/widgets",
      GITHUB_SHA: "deadbeef",
      GITHUB_REF: "refs/heads/main",
      GITHUB_RUN_ID: "99",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.com/token",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
    },
    fetchImpl: async (url) => {
      if (String(url).startsWith("https://oidc.example.com/token")) {
        return Response.json({ value: "gha-oidc-jwt" });
      }
      return planResponse;
    },
    writeState: async () => {},
    appendEnv: async () => {},
    appendOutput: async () => {},
    log: () => {},
  });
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
      fileExists: async () => true,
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

  it("registers synthetic job builds in auto mode without flake.nix and reports build events in post", async () => {
    const execMock = vi.fn(async () => ({ exitCode: 1, stdout: "", stderr: "should not run" }));
    const postedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const savedStates = new Map<string, ActionState>();
    const envExports: Record<string, string> = {};
    const outputs: Record<string, string> = {};

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith("https://oidc.example.com/token")) {
        return Response.json({ value: "oidc-jwt" });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      postedBodies.push({ url: urlStr, body });
      if (urlStr.endsWith("/api/v1/ingest/plan")) {
        const builds = body.builds as Array<{ drvPath: string }>;
        return Response.json({
          evaluationId: "eval-job-1",
          builds: [{ id: "bld-job-1", drvPath: builds[0]!.drvPath }],
        });
      }
      return Response.json({ ok: true });
    });

    const mainResult = await runActionMain({
      env: {
        INPUT_SERVER: "https://ci.example.com",
        GITHUB_REPOSITORY: "acme/app",
        GITHUB_SHA: "abc123",
        GITHUB_REF: "refs/heads/main",
        GITHUB_JOB: "test",
        GITHUB_RUN_ID: "42",
        GITHUB_RUN_ATTEMPT: "2",
        RUNNER_OS: "Linux",
        RUNNER_ARCH: "ARM64",
        GITHUB_ENV: "/tmp/env",
        GITHUB_OUTPUT: "/tmp/out",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.com/token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
      },
      fetchImpl: fetchMock,
      exec: execMock,
      fileExists: async () => false,
      writeState: async (path, state) => {
        savedStates.set(path, state);
      },
      appendEnv: async (_file, entries) => {
        Object.assign(envExports, entries);
      },
      appendOutput: async (_file, entries) => {
        Object.assign(outputs, entries);
      },
      log: () => {},
    });

    expect(execMock).not.toHaveBeenCalled();
    expect(mainResult.resolvedMode).toBe("job");
    expect(mainResult.buildId).toBe("bld-job-1");
    expect(envExports.UNICI_RESOLVED_MODE).toBe("job");
    expect(envExports.UNICI_BUILD_ID).toBe("bld-job-1");
    expect(outputs["build-id"]).toBe("bld-job-1");
    const planBody = postedBodies[0]?.body;
    expect(planBody?.builds).toEqual([
      {
        attrPath: "test",
        system: "aarch64-linux",
        drvPath: "job:gha:42:2:test",
        nixName: "test",
        isCached: false,
        priority: 100,
        dependsOnDrvPaths: [],
        outputs: [],
      },
    ]);

    // Status step overrides frozen job-status input on main
    const statusResult = await runActionStatus({
      env: {
        INPUT_STATUS: "success",
        UNICI_STATE_FILE: mainResult.stateFile,
        GITHUB_ENV: "/tmp/env",
      },
      readState: async (path) => savedStates.get(path)!,
      writeState: async (path, state) => {
        savedStates.set(path, state);
      },
      appendEnv: async (_file, entries) => {
        Object.assign(envExports, entries);
      },
      log: () => {},
    });
    expect(statusResult.status).toBe("succeeded");
    expect(envExports.UNICI_JOB_STATUS).toBe("succeeded");

    // Frozen job-status input on main cannot override state.finalStatus from status step
    postedBodies.length = 0;
    const postResult = await runActionPost({
      env: {
        UNICI_STATE_FILE: mainResult.stateFile,
        "INPUT_JOB-STATUS": "failure",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.com/token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
      },
      fetchImpl: fetchMock,
      readState: async (path) => savedStates.get(path)!,
      now: () => 3000,
      log: () => {},
    });
    expect(postResult.status).toBe("succeeded");
    expect(postedBodies[0]?.url).toContain("/api/v1/ingest/events");
    expect(postedBodies[0]?.body.events).toEqual([
      { buildId: "bld-job-1", status: "succeeded", stream: "system", timestamp: 3000 },
    ]);
    expect(postedBodies[1]?.url).toContain("/api/v1/ingest/complete");
    expect(postedBodies[1]?.body.buildId).toBe("bld-job-1");

    // Later failure in UNICI_JOB_STATUS overrides earlier succeeded state.finalStatus
    postedBodies.length = 0;
    const maskedFailResult = await runActionPost({
      env: {
        UNICI_STATE_FILE: mainResult.stateFile,
        UNICI_JOB_STATUS: "failed",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.com/token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
      },
      fetchImpl: fetchMock,
      readState: async (path) => savedStates.get(path)!,
      now: () => 3500,
      log: () => {},
    });
    expect(maskedFailResult.status).toBe("failed");
    expect(postedBodies[0]?.body.events).toEqual([
      {
        buildId: "bld-job-1",
        status: "failed_build",
        stream: "system",
        timestamp: 3500,
        failureMessage: "Job failed",
      },
    ]);
  });

  it("throws on corrupt state file, skips ENOENT, tags logs with buildId, and completes even when log streaming fails", async () => {
    const enoent = Object.assign(new Error("missing"), { code: "ENOENT" });
    expect(
      await runActionPost({
        env: { UNICI_STATE_FILE: "/tmp/nonexistent.json" },
        readState: async () => {
          throw enoent;
        },
        log: () => {},
      }),
    ).toEqual({ skipped: true });

    await expect(
      runActionPost({
        env: { UNICI_STATE_FILE: "/tmp/corrupt.json" },
        readState: async () => {
          throw new SyntaxError("Unexpected token");
        },
        log: () => {},
      }),
    ).rejects.toThrow("failed to parse state file");

    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    await runActionPost({
      env: {
        UNICI_STATE_FILE: "/tmp/job.json",
        UNICI_JOB_STATUS: "succeeded",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.com/token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
      },
      fetchImpl: async (url, init) => {
        if (String(url).startsWith("https://oidc.example.com/token")) {
          return Response.json({ value: "fresh-jwt" });
        }
        requests.push({
          url: String(url),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return Response.json({ ok: true });
      },
      readState: async () => ({
        serverUrl: "https://ci.example.com",
        oidcAudience: "https://ci.example.com",
        evaluationId: "eval-log",
        buildId: "bld-log-1",
        mode: "job",
        projectSlug: "acme/app",
        jobsetName: "main",
        commitSha: "abc",
        buildLogFile: "/tmp/job.log",
        cacheUrls: [],
        createdAt: 1000,
      }),
      openLogStream: () => chunksOf(["hello log\n"]),
      log: () => {},
    });
    const logReq = requests.find((entry) => entry.url.endsWith("/api/v1/ingest/events"));
    const logEvents = logReq?.body.events as Array<{ buildId?: string }> | undefined;
    expect(logEvents?.[0]?.buildId).toBe("bld-log-1");

    const completeUrls: string[] = [];
    await expect(
      runActionPost({
        env: {
          UNICI_STATE_FILE: "/tmp/job.json",
          UNICI_JOB_STATUS: "succeeded",
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.com/token",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
        },
        fetchImpl: async (url) => {
          const urlStr = String(url);
          if (urlStr.startsWith("https://oidc.example.com/token")) {
            return Response.json({ value: "fresh-jwt" });
          }
          completeUrls.push(urlStr);
          return Response.json({ ok: true });
        },
        readState: async () => ({
          serverUrl: "https://ci.example.com",
          oidcAudience: "https://ci.example.com",
          evaluationId: "eval-log-err",
          buildId: "bld-log-err",
          mode: "job",
          projectSlug: "acme/app",
          jobsetName: "main",
          commitSha: "abc",
          buildLogFile: "/tmp/job.log",
          cacheUrls: [],
          createdAt: 1000,
        }),
        openLogStream: () => ({
          async *[Symbol.asyncIterator]() {
            yield "partial";
            throw new Error("disk read failed");
          },
        }),
        log: () => {},
      }),
    ).rejects.toThrow("disk read failed");
    expect(completeUrls.some((url) => url.endsWith("/api/v1/ingest/complete"))).toBe(true);
  });

  it("fails safe to failed when job status is omitted and executes bundled status.mjs", async () => {
    const warnings: string[] = [];
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const result = await runActionPost({
      env: {
        UNICI_STATE_FILE: "/tmp/state.json",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.com/token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
      },
      fetchImpl: async (url, init) => {
        if (String(url).startsWith("https://oidc.example.com/token")) {
          return Response.json({ value: "fresh-jwt" });
        }
        requests.push({
          url: String(url),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return Response.json({ ok: true });
      },
      readState: async () => ({
        serverUrl: "https://ci.example.com",
        oidcAudience: "https://ci.example.com",
        evaluationId: "eval-missing-status",
        projectSlug: "acme/widgets",
        jobsetName: "main",
        commitSha: "deadbeef",
        cacheUrls: [],
        createdAt: 1000,
      }),
      log: (message) => warnings.push(message),
    });
    expect(result.status).toBe("failed");
    expect(warnings.some((entry) => entry.includes("::warning::"))).toBe(true);
    expect(requests[0]?.body.status).toBe("failed");

    const dir = await mkdtemp(join(tmpdir(), "unici-action-dist-"));
    try {
      const stateFile = join(dir, "state.json");
      await writeFile(
        stateFile,
        JSON.stringify({
          serverUrl: "https://ci.example.com",
          oidcAudience: "https://ci.example.com",
          evaluationId: "eval-dist",
          projectSlug: "acme/app",
          jobsetName: "main",
          commitSha: "abc",
          cacheUrls: [],
          createdAt: 1000,
        }),
      );
      await execFileAsync(process.execPath, ["action/dist/status.mjs"], {
        env: { ...process.env, INPUT_STATUS: "cancelled", UNICI_STATE_FILE: stateFile },
      });
      const updated = await readActionState(stateFile);
      expect(updated.finalStatus).toBe("cancelled");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("includes server error details when /api/v1/ingest/plan fails", async () => {
    await expect(
      runPlanFailure(Response.json({ error: "JWT audience mismatch" }, { status: 401 })),
    ).rejects.toThrow("HTTP 401 (JWT audience mismatch)");
    await expect(
      runPlanFailure(new Response("x".repeat(8 * 1024), { status: 401 })),
    ).rejects.toThrow(/^POST \/api\/v1\/ingest\/plan failed: HTTP 401$/);
  });

  it("merges scheduled-targets-file, sends flake.lock, and skips complete when finalize=false on success", async () => {
    const savedStates = new Map<string, ActionState>();
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const logs: string[] = [];
    const files: Record<string, string> = {
      "/tmp/candidates.json": JSON.stringify([
        {
          name: "cached-pkg",
          system: "x86_64-linux",
          outputName: "out",
          drvPath: "/nix/store/cached.drv",
          outputPath: "/nix/store/cached-out",
        },
        {
          name: "todo-pkg",
          system: "x86_64-linux",
          outputName: "out",
          drvPath: "/nix/store/todo.drv",
          outputPath: "/nix/store/todo-out",
        },
      ]),
      "/tmp/scheduled.json": JSON.stringify([
        {
          name: "todo-pkg",
          system: "x86_64-linux",
          outputName: "out",
          drvPath: "/nix/store/todo.drv",
          outputPath: "/nix/store/todo-out",
        },
      ]),
      "flake.lock": '{"version":7}',
    };
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith("https://oidc.example.com/token")) {
        return Response.json({ value: "oidc-jwt" });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push({ url: urlStr, body });
      if (urlStr.endsWith("/api/v1/ingest/plan")) {
        return Response.json({
          evaluationId: "eval-split-1",
          builds: [
            { id: "b1", drvPath: "/nix/store/cached.drv", currentAttemptId: null },
            { id: "b2", drvPath: "/nix/store/todo.drv", currentAttemptId: "att-active" },
          ],
        });
      }
      return Response.json({ ok: true });
    });

    const mainRes = await runActionMain({
      env: {
        INPUT_SERVER: "https://ci.example.com",
        INPUT_MODE: "nix",
        "INPUT_TARGETS-FILE": "/tmp/candidates.json",
        "INPUT_SCHEDULED-TARGETS-FILE": "/tmp/scheduled.json",
        "INPUT_BUILT-OUTPUTS-FILE": "/tmp/built.txt",
        INPUT_FINALIZE: "false",
        GITHUB_REPOSITORY: "acme/widgets",
        GITHUB_SHA: "deadbeef",
        GITHUB_REF: "refs/heads/main",
        GITHUB_RUN_ID: "55",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.com/token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
      },
      fetchImpl: fetchMock,
      fileExists: async (path) => path in files,
      readFileText: async (path) => files[path]!,
      writeState: async (path, state) => {
        savedStates.set(path, state);
      },
      appendEnv: async () => {},
      appendOutput: async () => {},
      log: () => {},
    });

    const planBuilds = requests[0]?.body.builds as Array<{ drvPath: string; isCached: boolean }>;
    expect(planBuilds).toEqual([
      expect.objectContaining({ drvPath: "/nix/store/cached.drv", isCached: true }),
      expect.objectContaining({ drvPath: "/nix/store/todo.drv", isCached: false }),
    ]);
    expect(requests[0]?.body.flakeLock).toBe('{"version":7}');
    const state = savedStates.get(mainRes.stateFile)!;
    expect(state.finalize).toBe(false);
    expect(state.skipStatusDrvPaths).toEqual(["/nix/store/todo.drv"]);

    // Success with finalize=false keeps evaluation open without calling /ingest/complete
    requests.length = 0;
    await runActionPost({
      env: {
        UNICI_STATE_FILE: mainRes.stateFile,
        UNICI_JOB_STATUS: "success",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.com/token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
      },
      fetchImpl: fetchMock,
      readState: async () => state,
      log: (msg) => logs.push(msg),
    });
    expect(requests.some((r) => r.url.endsWith("/api/v1/ingest/complete"))).toBe(false);
    expect(logs.some((msg) => msg.includes("keeping evaluation eval-split-1 open"))).toBe(true);

    // Failure with finalize=false still finalizes the evaluation
    requests.length = 0;
    await runActionPost({
      env: {
        UNICI_STATE_FILE: mainRes.stateFile,
        UNICI_JOB_STATUS: "failure",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.com/token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
      },
      fetchImpl: fetchMock,
      readState: async () => state,
      log: () => {},
    });
    expect(requests.some((r) => r.url.endsWith("/api/v1/ingest/complete"))).toBe(true);
  });

  it("emits batched per-drv events from built-outputs-file, handles multi-output drvs, skips active attempts, and detects timeout", async () => {
    const targets = [
      {
        name: "multi",
        system: "x86_64-linux",
        outputName: "out",
        drvPath: "/nix/store/multi.drv",
        outputPath: "/nix/store/multi-out",
      },
      {
        name: "multi",
        system: "x86_64-linux",
        outputName: "dev",
        drvPath: "/nix/store/multi.drv",
        outputPath: "/nix/store/multi-dev",
      },
      {
        name: "skipped",
        system: "x86_64-linux",
        outputName: "out",
        drvPath: "/nix/store/skipped.drv",
        outputPath: "/nix/store/skipped-out",
      },
      ...Array.from({ length: 105 }, (_, i) => ({
        name: `pkg-${i}`,
        system: "x86_64-linux",
        outputName: "out",
        drvPath: `/nix/store/pkg-${i}.drv`,
        outputPath: `/nix/store/pkg-${i}-out`,
      })),
    ];
    const builtPaths = [
      "/nix/store/multi-out",
      ...Array.from({ length: 105 }, (_, i) => `/nix/store/pkg-${i}-out`),
    ].join("\n");

    const eventBatches: Array<Array<Record<string, unknown>>> = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith("https://oidc.example.com/token")) {
        return Response.json({ value: "oidc-jwt" });
      }
      if (urlStr.endsWith("/api/v1/ingest/events")) {
        const body = JSON.parse(String(init?.body)) as {
          events: Array<Record<string, unknown>>;
        };
        eventBatches.push(body.events);
      }
      return Response.json({ ok: true });
    });

    const result = await runActionPost({
      env: {
        UNICI_STATE_FILE: "/tmp/state.json",
        UNICI_JOB_STATUS: "failure",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.com/token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
      },
      fetchImpl: fetchMock,
      readState: async () => ({
        serverUrl: "https://ci.example.com",
        oidcAudience: "https://ci.example.com",
        evaluationId: "eval-batch-1",
        mode: "nix",
        projectSlug: "acme/widgets",
        jobsetName: "main",
        commitSha: "deadbeef",
        targetsFile: "/tmp/scheduled.json",
        builtOutputsFile: "/tmp/built.txt",
        buildLogFile: "/tmp/nix-build.log",
        finalize: true,
        skipStatusDrvPaths: ["/nix/store/skipped.drv"],
        cacheUrls: [],
        createdAt: 1000,
      }),
      readFileText: async (path) =>
        path === "/tmp/scheduled.json" ? JSON.stringify(targets) : builtPaths,
      openLogStream: () =>
        chunksOf([
          "The distributed build exceeded its 45-minute budget; publishing whatever finished.\n",
        ]),
      now: () => 5000,
      log: () => {},
    });

    expect(result.failureKind).toBe("execution_timeout");
    const statusBatches = eventBatches.filter((batch) =>
      batch.some((e) => e.drvPath !== undefined),
    );
    expect(statusBatches.length).toBeGreaterThanOrEqual(2);
    for (const batch of statusBatches) {
      expect(batch.length).toBeLessThanOrEqual(100);
    }
    const flat = statusBatches.flat();
    expect(flat.find((e) => e.drvPath === "/nix/store/skipped.drv")).toBeUndefined();
    expect(flat.find((e) => e.drvPath === "/nix/store/multi.drv")).toMatchObject({
      status: "failed_build",
      failureKind: "execution_timeout",
    });
    expect(flat.find((e) => e.drvPath === "/nix/store/pkg-0.drv")?.status).toBe("succeeded");
  });
});
