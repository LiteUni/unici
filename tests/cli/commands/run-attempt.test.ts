import { describe, expect, it, vi } from "vitest";
import { runAttemptCommand, type ExecCommandInput } from "../../../src/cli/commands/run-attempt.ts";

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
});
