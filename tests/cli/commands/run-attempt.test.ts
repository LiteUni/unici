import { describe, expect, it, vi } from "vitest";
import {
  runAttemptCommand,
  type ExecCommandInput,
} from "../../../packages/cli/src/commands/run-attempt.ts";

function makeClaimResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    attemptId: "att-1",
    buildId: "bld-1",
    evaluationId: "eval-1",
    projectSlug: "acme/widgets",
    attrPath: "packages.x86_64-linux.hello",
    system: "x86_64-linux",
    drvPath: "/nix/store/aaa-hello.drv",
    trustTier: "trusted_only",
    memoryMbHint: 4096,
    diskGbHint: 20,
    timeoutSecHint: 1800,
    substituters: ["https://cache.example.com"],
    heartbeatIntervalSec: 0,
    ...overrides,
  };
}

describe("runAttemptCommand", () => {
  it("runs claim -> eval -> build -> firn push -> complete on trusted attempts", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const commands: ExecCommandInput[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push({ url: String(url), body });
      if (String(url).endsWith("/api/v1/attempts/claim")) {
        return Response.json(
          makeClaimResponse({
            preEvaluated: false,
            writeCredentials: [
              {
                cacheId: "firn-1",
                kind: "firn",
                endpoint: "https://cache.example.com",
                cacheName: "main",
                token: "secret-write-token",
                expiresAtSec: null,
                scope: "main",
              },
            ],
          }),
        );
      }
      return Response.json({ ok: true });
    });

    const result = await runAttemptCommand(
      {
        serverUrl: "https://ci.example.com/",
        attemptId: "att-1",
        claimToken: "claim-tok",
        attrRoots: ["packages.x86_64-linux"],
        runnerName: "worker-1",
      },
      {
        fetchImpl: fetchMock,
        exec: async (input) => {
          commands.push(input);
          if (input.command === "nix-eval-jobs") {
            input.onStdout?.(
              JSON.stringify({
                attr: "packages.x86_64-linux.hello",
                system: "x86_64-linux",
                drvPath: "/nix/store/aaa-hello.drv",
                name: "hello-1.0",
                outputs: { out: "/nix/store/bbb-hello" },
                isCached: false,
              }),
            );
            return { exitCode: 0, signal: null };
          }
          if (input.command === "nix") {
            input.onStderr?.('@nix {"action":"result","id":1,"type":101,"fields":["compiling"]}\n');
            input.onStdout?.("/nix/store/bbb-hello\n");
            return { exitCode: 0, signal: null };
          }
          return { exitCode: 0, signal: null };
        },
        readMetrics: async () => ({ memoryPeakMb: 512, oomKilled: false, diskUsedGb: 10 }),
        now: () => 5000,
        writeStdout: () => {},
        writeStderr: () => {},
      },
    );

    expect(result.status).toBe("succeeded");
    expect(result.pushed).toBe(true);
    expect(result.outputs).toEqual([{ name: "out", outPath: "/nix/store/bbb-hello" }]);

    expect(commands.map((entry) => entry.command)).toEqual(["nix-eval-jobs", "nix", "firn"]);
    expect(commands[0]?.args).toContain("allow-import-from-derivation");
    expect(commands[0]?.args).toContain("false");
    expect(commands[1]?.args).toContain("extra-substituters");
    expect(commands[1]?.args).toContain("https://cache.example.com");
    expect(commands[1]?.args).toContain("/nix/store/aaa-hello.drv^*");
    expect(commands[2]?.args).toEqual([
      "push",
      "--url",
      "https://cache.example.com",
      "/nix/store/bbb-hello",
    ]);
    expect(commands[2]?.env?.FIRN_TOKEN).toBe("secret-write-token");
    expect(commands[2]?.args).not.toContain("secret-write-token");

    const completeRequest = requests.find((entry) =>
      entry.url.endsWith("/api/v1/attempts/complete"),
    );
    expect(completeRequest?.body.status).toBe("succeeded");
  });

  it("refuses to push outputs for untrusted ephemeral_sandboxed attempts", async () => {
    const commands: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith("/api/v1/attempts/claim")) {
        return Response.json(
          makeClaimResponse({
            trustTier: "ephemeral_sandboxed",
            writeCredentials: [
              {
                cacheId: "attic-1",
                kind: "attic",
                endpoint: "https://cache.example.com",
                cacheName: "main",
                token: "should-never-be-used",
                expiresAtSec: null,
                scope: "main",
              },
            ],
          }),
        );
      }
      return Response.json({ ok: true });
    });

    const result = await runAttemptCommand(
      {
        serverUrl: "https://ci.example.com",
        attemptId: "att-1",
        claimToken: "claim-tok",
      },
      {
        fetchImpl: fetchMock,
        exec: async (input) => {
          commands.push(input.command);
          input.onStdout?.("/nix/store/bbb-hello\n");
          return { exitCode: 0, signal: null };
        },
        readMetrics: async () => undefined,
        writeStdout: () => {},
        writeStderr: () => {},
      },
    );

    expect(result.status).toBe("succeeded");
    expect(result.pushed).toBe(false);
    expect(commands).toEqual(["nix"]);
  });

  it("classifies oom from cgroup metrics and drv_failed from nix build failure", async () => {
    const oomRequests: Array<Record<string, unknown>> = [];
    const oomResult = await runAttemptCommand(
      {
        serverUrl: "https://ci.example.com",
        attemptId: "att-oom",
        claimToken: "claim-tok",
      },
      {
        fetchImpl: async (url, init) => {
          if (String(url).endsWith("/api/v1/attempts/claim")) {
            return Response.json(makeClaimResponse({ attemptId: "att-oom" }));
          }
          if (String(url).endsWith("/api/v1/attempts/complete")) {
            oomRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          }
          return Response.json({ ok: true });
        },
        exec: async () => ({ exitCode: 137, signal: null }),
        readMetrics: async () => ({ memoryPeakMb: 8192, oomKilled: true, oomKillCount: 1 }),
        writeStdout: () => {},
        writeStderr: () => {},
      },
    );

    expect(oomResult.status).toBe("infra_error");
    expect(oomResult.failureKind).toBe("oom");
    expect(oomRequests[0]?.failureKind).toBe("oom");

    const drvResult = await runAttemptCommand(
      {
        serverUrl: "https://ci.example.com",
        attemptId: "att-drv",
        claimToken: "claim-tok",
      },
      {
        fetchImpl: async (url) => {
          if (String(url).endsWith("/api/v1/attempts/claim")) {
            return Response.json(makeClaimResponse({ attemptId: "att-drv" }));
          }
          return Response.json({ ok: true });
        },
        exec: async (input) => {
          input.onStderr?.("error: builder for '/nix/store/x.drv' failed with exit code 1\n");
          return { exitCode: 1, signal: null };
        },
        readMetrics: async () => ({ memoryPeakMb: 256, oomKilled: false }),
        writeStdout: () => {},
        writeStderr: () => {},
      },
    );

    expect(drvResult.status).toBe("build_error");
    expect(drvResult.failureKind).toBe("drv_failed");
  });

  it("runs [fallback].command from .unici.toml for synthetic fallback attempts", async () => {
    const commands: ExecCommandInput[] = [];
    const completeBodies: Record<string, unknown>[] = [];
    const result = await runAttemptCommand(
      {
        serverUrl: "https://ci.example.com",
        attemptId: "att-cmd",
        claimToken: "claim-tok",
      },
      {
        fetchImpl: async (url, init) => {
          if (String(url).endsWith("/api/v1/attempts/claim")) {
            return Response.json(
              makeClaimResponse({
                attemptId: "att-cmd",
                drvPath: "fallback:gha:10:20",
                commitSha: "abc123",
                gitRef: "refs/heads/main",
              }),
            );
          }
          if (String(url).endsWith("/api/v1/attempts/complete")) {
            completeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          }
          return Response.json({ ok: true });
        },
        fileExists: async (path) => path === ".unici.toml",
        readFileText: async () => '[fallback]\nenabled = true\ncommand = "swift test"\n',
        exec: async (input) => {
          commands.push(input);
          input.onStdout?.("All tests passed\n");
          return { exitCode: 0, signal: null };
        },
        readMetrics: async () => undefined,
        writeStdout: () => {},
        writeStderr: () => {},
      },
    );

    expect(result.status).toBe("succeeded");
    expect(commands).toHaveLength(1);
    expect(commands[0]?.command).toBe("sh");
    expect(commands[0]?.args).toEqual(["-lc", "swift test"]);
    expect(commands[0]?.env?.UNICI_COMMIT_SHA).toBe("abc123");
    expect(completeBodies[0]?.status).toBe("succeeded");
  });

  it("expands synthetic fallback flakes, streams per-drv events, matches activeBuildId, and pushes outputs", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const commands: ExecCommandInput[] = [];
    const result = await runAttemptCommand(
      {
        serverUrl: "https://ci.example.com",
        attemptId: "att-fb",
        claimToken: "claim-tok",
      },
      {
        fetchImpl: async (url, init) => {
          const urlStr = String(url);
          if (urlStr.endsWith("/api/v1/attempts/claim")) {
            return Response.json(
              makeClaimResponse({
                attemptId: "att-fb",
                system: "aarch64-darwin",
                drvPath: "fallback:gha:10:21",
                writeCredentials: [
                  {
                    cacheId: "firn-1",
                    kind: "firn",
                    endpoint: "https://cache.example.com",
                    cacheName: "main",
                    token: "push-tok",
                    expiresAtSec: null,
                    scope: "main",
                  },
                ],
              }),
            );
          }
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          requests.push({ url: urlStr, body });
          if (urlStr.endsWith("/api/v1/attempts/expand-plan")) {
            return Response.json({
              ok: true,
              activeBuildId: "bld-b",
              builds: [
                { id: "bld-a", drvPath: "/nix/store/aaa-a.drv" },
                { id: "bld-b", drvPath: "/nix/store/bbb-b.drv" },
              ],
            });
          }
          return Response.json({ ok: true });
        },
        fileExists: async (path) => path === "flake.nix" || path === "flake.lock",
        readFileText: async () => '{"version":7}',
        exec: async (input) => {
          commands.push(input);
          if (input.command === "nix-eval-jobs") {
            const target = input.args[input.args.length - 1] ?? "";
            if (target.includes("hydraJobs")) {
              return { exitCode: 1, signal: null };
            }
            if (target.includes("checks")) {
              input.onStdout?.(
                [
                  JSON.stringify({
                    attr: "checks.aarch64-darwin.a",
                    system: "aarch64-darwin",
                    drvPath: "/nix/store/aaa-a.drv",
                    name: "a",
                    outputs: { out: "/nix/store/aaa-out" },
                    isCached: false,
                  }),
                  JSON.stringify({
                    attr: "checks.aarch64-darwin.b",
                    system: "aarch64-darwin",
                    drvPath: "/nix/store/bbb-b.drv",
                    name: "b",
                    outputs: { out: "/nix/store/bbb-out" },
                    isCached: false,
                  }),
                  JSON.stringify({
                    attr: "checks.x86_64-linux.ignored",
                    system: "x86_64-linux",
                    drvPath: "/nix/store/linux.drv",
                    name: "ignored",
                    outputs: { out: "/nix/store/linux-out" },
                    isCached: false,
                  }),
                ].join("\n"),
              );
            }
            return { exitCode: 0, signal: null };
          }
          if (input.command === "nix") {
            input.onStderr?.(
              '@nix {"action":"start","id":7,"type":105,"fields":["/nix/store/bbb-b.drv"]}\n' +
                '@nix {"action":"result","id":7,"type":101,"fields":["building b"]}\n',
            );
            input.onStdout?.("/nix/store/aaa-out\n/nix/store/bbb-out\n");
            return { exitCode: 0, signal: null };
          }
          return { exitCode: 0, signal: null };
        },
        readMetrics: async () => undefined,
        now: () => 9000,
        writeStdout: () => {},
        writeStderr: () => {},
      },
    );

    expect(result.status).toBe("succeeded");
    expect(result.pushed).toBe(true);
    expect(result.outputs).toEqual([{ name: "out", outPath: "/nix/store/bbb-out" }]);

    const expandCall = requests.find((r) => r.url.endsWith("/api/v1/attempts/expand-plan"));
    expect(expandCall?.body.flakeLock).toBe('{"version":7}');
    expect(
      ((expandCall?.body.builds ?? []) as Array<{ drvPath: string }>).map((b) => b.drvPath),
    ).toEqual(["/nix/store/aaa-a.drv", "/nix/store/bbb-b.drv"]);

    const nixCmd = commands.find((c) => c.command === "nix");
    expect(nixCmd?.args).toContain("--keep-going");
    expect(nixCmd?.args).toContain("/nix/store/aaa-a.drv^*");
    expect(nixCmd?.args).toContain("/nix/store/bbb-b.drv^*");

    const events = requests
      .filter((r) => r.url.endsWith("/api/v1/attempts/events"))
      .flatMap((r) => r.body.events as Array<Record<string, unknown>>);
    expect(events.some((e) => e.drvPath === "/nix/store/bbb-b.drv" && e.status === "running")).toBe(
      true,
    );
    expect(
      events.some((e) => e.drvPath === "/nix/store/bbb-b.drv" && e.status === "succeeded"),
    ).toBe(true);
    // Tracked build stderr uploads only through /attempts/events, not duplicated via heartbeat
    const heartbeats = requests.filter((r) => r.url.endsWith("/api/v1/attempts/heartbeat"));
    expect(
      heartbeats.some(
        (h) => typeof h.body.logChunk === "string" && h.body.logChunk.includes("building b"),
      ),
    ).toBe(false);
  });

  it("avoids emitting failed_build on synthetic fallback infra failures and rejects repos without command or flake.nix", async () => {
    const oomEvents: Array<Record<string, unknown>> = [];
    const oomResult = await runAttemptCommand(
      {
        serverUrl: "https://ci.example.com",
        attemptId: "att-oom-fb",
        claimToken: "claim-tok",
      },
      {
        fetchImpl: async (url, init) => {
          const urlStr = String(url);
          if (urlStr.endsWith("/api/v1/attempts/claim")) {
            return Response.json(
              makeClaimResponse({
                attemptId: "att-oom-fb",
                drvPath: "fallback:gha:1:2",
              }),
            );
          }
          if (urlStr.endsWith("/api/v1/attempts/expand-plan")) {
            return Response.json({ ok: true, activeBuildId: "bld-1" });
          }
          if (urlStr.endsWith("/api/v1/attempts/events")) {
            const body = JSON.parse(String(init?.body)) as {
              events: Array<Record<string, unknown>>;
            };
            oomEvents.push(...body.events);
          }
          return Response.json({ ok: true });
        },
        fileExists: async (path) => path === "flake.nix",
        exec: async (input) => {
          if (input.command === "nix-eval-jobs") {
            input.onStdout?.(
              JSON.stringify({
                attr: "hydraJobs.x86_64-linux.app",
                system: "x86_64-linux",
                drvPath: "/nix/store/app.drv",
                name: "app",
                outputs: { out: "/nix/store/app-out" },
                isCached: false,
              }),
            );
            return { exitCode: 0, signal: null };
          }
          return { exitCode: 137, signal: null };
        },
        readMetrics: async () => ({ oomKilled: true }),
        writeStdout: () => {},
        writeStderr: () => {},
      },
    );
    expect(oomResult.status).toBe("infra_error");
    expect(oomResult.failureKind).toBe("oom");
    expect(oomEvents.some((e) => e.status === "failed_build")).toBe(false);

    const missingResult = await runAttemptCommand(
      {
        serverUrl: "https://ci.example.com",
        attemptId: "att-missing",
        claimToken: "claim-tok",
      },
      {
        fetchImpl: async (url) => {
          if (String(url).endsWith("/api/v1/attempts/claim")) {
            return Response.json(
              makeClaimResponse({
                attemptId: "att-missing",
                drvPath: "fallback:gha:3:4",
              }),
            );
          }
          return Response.json({ ok: true });
        },
        fileExists: async () => false,
        readMetrics: async () => undefined,
        writeStdout: () => {},
        writeStderr: () => {},
      },
    );
    expect(missingResult.status).toBe("build_error");
    expect(missingResult.failureMessage).toContain("[fallback] command");
    expect(missingResult.failureMessage).toContain("flake.nix");
  });
});
