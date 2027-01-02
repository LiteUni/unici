import { describe, expect, it } from "vitest";
import {
  createGitHubActionsJobHydrator,
  fetchGitHubActionsJobLogView,
  matchGitHubWorkflowJob,
  parseGitHubActionsJobDrvPath,
  partitionGitHubJobLogs,
} from "../../../packages/server/src/facades/github-actions-logs.ts";

describe("github actions job log hydrator", () => {
  it("parses job:gha drvPath values including job keys with colons", () => {
    expect(parseGitHubActionsJobDrvPath("job:gha:53186163:1:tests")).toEqual({
      runId: "53186163",
      runAttempt: 1,
      jobKey: "tests",
    });
    expect(parseGitHubActionsJobDrvPath("job:gha:53186163:2:build:macos:arm64")).toEqual({
      runId: "53186163",
      runAttempt: 2,
      jobKey: "build:macos:arm64",
    });
    expect(parseGitHubActionsJobDrvPath("/nix/store/abc-foo.drv")).toBeNull();
    expect(parseGitHubActionsJobDrvPath("job:gha:abc:1:tests")).toBeNull();
    expect(parseGitHubActionsJobDrvPath("job:gha:123:0:tests")).toBeNull();
    expect(parseGitHubActionsJobDrvPath("job:gha:123:1:")).toBeNull();
  });

  it("matches workflow jobs by exact name, matrix prefix, single-job fallback, and start timestamp", () => {
    const baseJob = {
      id: 1,
      name: "Test flake and workflows",
      status: "completed",
      conclusion: "success",
      started_at: "2027-01-01T19:14:05Z",
      steps: [],
    };
    expect(matchGitHubWorkflowJob([baseJob], "tests", Date.parse("2027-01-01T19:14:11Z"))?.id).toBe(
      1,
    );

    const matrixJobs = [
      { ...baseJob, id: 10, name: "build (x86_64-linux)", started_at: "2027-01-01T19:10:00Z" },
      { ...baseJob, id: 11, name: "build (aarch64-darwin)", started_at: "2027-01-01T19:14:08Z" },
    ];
    expect(
      matchGitHubWorkflowJob(matrixJobs, "build", Date.parse("2027-01-01T19:14:11Z"))?.id,
    ).toBe(10);
    expect(
      matchGitHubWorkflowJob(matrixJobs, "package", Date.parse("2027-01-01T19:14:11Z"))?.id,
    ).toBe(11);
  });

  it("partitions timestamped logs across steps, omits passing boilerplate cleanup, keeps failing cleanup, and truncates long steps", () => {
    const longBody = Array.from(
      { length: 600 },
      (_, index) => `2027-01-01T19:14:2${index < 10 ? 0 : 1}.0000000Z line-${index + 1}`,
    ).join("\n");
    const rawLog = [
      "\uFEFF2027-01-01T19:14:01.0000000Z Current runner version: '2.320.0'",
      "2027-01-01T19:14:02.0000000Z Complete job name: tests",
      "2027-01-01T19:14:05.0000000Z ##[group]Run actions/checkout@v4",
      "2027-01-01T19:14:05.5000000Z ##[endgroup]",
      "2027-01-01T19:14:06.0000000Z [command]/usr/bin/git init",
      "2027-01-01T19:14:10.0000000Z ##[group]Run /home/runner/_actions/nested/script.sh",
      "2027-01-01T19:14:10.5000000Z nested composite output",
      "2027-01-01T19:14:11.0000000Z ##[group]Run just lint",
      "2027-01-01T19:14:11.1000000Z ##[endgroup]",
      "2027-01-01T19:14:12.0000000Z \x1b[32mok\x1b[0m",
      "2027-01-01T19:14:13.0000000Z ##[error]lint failed",
      "2027-01-01T19:14:14.0000000Z ##[warning]deprecated flag",
      longBody,
      "2027-01-01T19:14:40.0000000Z Post job cleanup.",
      "2027-01-01T19:14:41.0000000Z Cleaning up orphan processes",
    ].join("\n");

    const passingSteps = partitionGitHubJobLogs({
      job: {
        id: 42,
        name: "tests",
        status: "completed",
        conclusion: "success",
        started_at: "2027-01-01T19:14:01Z",
        steps: [
          {
            name: "Set up job",
            status: "completed",
            conclusion: "success",
            number: 1,
            started_at: "2027-01-01T19:14:01Z",
            completed_at: "2027-01-01T19:14:03Z",
          },
          {
            name: "Checkout",
            status: "completed",
            conclusion: "success",
            number: 2,
            started_at: "2027-01-01T19:14:05Z",
            completed_at: "2027-01-01T19:14:09Z",
          },
          {
            name: "Lint",
            status: "completed",
            conclusion: "success",
            number: 3,
            started_at: "2027-01-01T19:14:11Z",
            completed_at: "2027-01-01T19:14:30Z",
          },
          {
            name: "Skipped step",
            status: "completed",
            conclusion: "skipped",
            number: 4,
            started_at: "2027-01-01T19:14:30Z",
            completed_at: "2027-01-01T19:14:30Z",
          },
          {
            name: "Post Checkout",
            status: "completed",
            conclusion: "success",
            number: 5,
            started_at: "2027-01-01T19:14:40Z",
            completed_at: "2027-01-01T19:14:40Z",
          },
          {
            name: "Complete job",
            status: "completed",
            conclusion: "success",
            number: 6,
            started_at: "2027-01-01T19:14:41Z",
            completed_at: "2027-01-01T19:14:41Z",
          },
        ],
      },
      rawLogText: rawLog,
    });

    expect(passingSteps.map((step) => step.name)).toEqual(["Set up job", "Checkout", "Lint"]);
    expect(passingSteps[0]?.kind).toBe("system");
    expect(passingSteps[1]?.command).toBe("actions/checkout@v4");
    expect(
      passingSteps[1]?.lines.some((line) => line.content === "\x1b[36m$ /usr/bin/git init\x1b[0m"),
    ).toBe(true);
    expect(passingSteps[2]?.command).toBe("just lint");
    expect(passingSteps[2]?.lines[0]?.content).toBe("\x1b[32mok\x1b[0m");
    expect(passingSteps[2]?.lines[1]).toMatchObject({
      content: "\x1b[31m✖ lint failed\x1b[0m",
      stream: "stderr",
    });
    expect(passingSteps[2]?.lines[2]?.content).toBe("\x1b[33m⚠ deprecated flag\x1b[0m");
    expect(passingSteps[2]?.lines).toHaveLength(500);
    expect(passingSteps[2]?.lines.some((line) => line.content.includes("lines omitted"))).toBe(
      true,
    );

    const failingCleanupSteps = partitionGitHubJobLogs({
      job: {
        id: 43,
        name: "tests",
        status: "completed",
        conclusion: "failure",
        started_at: "2027-01-01T19:14:01Z",
        steps: [
          {
            name: "Post Checkout",
            status: "completed",
            conclusion: "failure",
            number: 5,
            started_at: "2027-01-01T19:14:40Z",
            completed_at: "2027-01-01T19:14:41Z",
          },
        ],
      },
      rawLogText: rawLog,
    });
    expect(failingCleanupSteps.map((step) => step.name)).toEqual(["Post Checkout"]);
    expect(failingCleanupSteps[0]?.outcome).toBe("failed");
  });

  it("strips Authorization on 302 blob redirect, rejects unsafe redirects, and skips /logs while in progress", async () => {
    const seenHeaders: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("authorization");
      seenHeaders.push({ url, auth });
      if (url.includes("/actions/runs/100/attempts/1/jobs")) {
        return Response.json({
          jobs: [
            {
              id: 777,
              name: "tests",
              html_url: "https://github.com/acme/widgets/actions/runs/100/job/777",
              runner_name: "ubuntu-latest",
              status: "completed",
              conclusion: "success",
              started_at: "2027-01-01T10:00:00Z",
              steps: [
                {
                  name: "Set up job",
                  status: "completed",
                  conclusion: "success",
                  number: 1,
                  started_at: "2027-01-01T10:00:00Z",
                  completed_at: "2027-01-01T10:00:02Z",
                },
              ],
            },
          ],
        });
      }
      if (url.includes("/actions/jobs/777/logs")) {
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://blob.example.com/logs/777?sig=secret",
          },
        });
      }
      if (url === "https://blob.example.com/logs/777?sig=secret") {
        if (auth !== null) {
          return new Response("unexpected Authorization header", { status: 401 });
        }
        return new Response("2027-01-01T10:00:00.0000000Z runner ready\n", { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const hydrator = createGitHubActionsJobHydrator({ fetchImpl });
    const view = await hydrator.hydrate({
      repoFullName: "acme/widgets",
      runId: "100",
      runAttempt: 1,
      jobKey: "tests",
      buildCreatedAtMs: Date.parse("2027-01-01T10:00:01Z"),
      token: "ghs_test_token",
    });
    expect(view?.steps[0]?.lines[0]?.content).toBe("runner ready");
    expect(seenHeaders).toEqual([
      {
        url: "https://api.github.com/repos/acme/widgets/actions/runs/100/attempts/1/jobs?per_page=100",
        auth: "Bearer ghs_test_token",
      },
      {
        url: "https://api.github.com/repos/acme/widgets/actions/jobs/777/logs",
        auth: "Bearer ghs_test_token",
      },
      {
        url: "https://blob.example.com/logs/777?sig=secret",
        auth: null,
      },
    ]);

    // Unsafe redirect target is rejected
    await expect(
      fetchGitHubActionsJobLogView({
        repoFullName: "acme/widgets",
        runId: "100",
        runAttempt: 1,
        jobKey: "tests",
        buildCreatedAtMs: Date.parse("2027-01-01T10:00:01Z"),
        token: "ghs_test_token",
        fetchImpl: async (input) => {
          if (String(input).includes("/jobs?")) {
            return Response.json({
              jobs: [
                {
                  id: 778,
                  name: "tests",
                  status: "completed",
                  conclusion: "success",
                  started_at: "2027-01-01T10:00:00Z",
                  steps: [],
                },
              ],
            });
          }
          return new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1/internal" },
          });
        },
      }),
    ).rejects.toThrow("must use https://");

    // In-progress job returns live step metadata without fetching /logs
    let fetchedLogs = false;
    const activeView = await fetchGitHubActionsJobLogView({
      repoFullName: "acme/widgets",
      runId: "101",
      runAttempt: 1,
      jobKey: "tests",
      buildCreatedAtMs: Date.parse("2027-01-01T10:00:01Z"),
      token: "ghs_test_token",
      fetchImpl: async (input) => {
        if (String(input).includes("/logs")) {
          fetchedLogs = true;
        }
        return Response.json({
          jobs: [
            {
              id: 779,
              name: "tests",
              status: "in_progress",
              started_at: "2027-01-01T10:00:00Z",
              steps: [
                {
                  name: "Set up job",
                  status: "completed",
                  conclusion: "success",
                  number: 1,
                  started_at: "2027-01-01T10:00:00Z",
                  completed_at: "2027-01-01T10:00:01Z",
                },
                {
                  name: "Run tests",
                  status: "in_progress",
                  number: 2,
                  started_at: "2027-01-01T10:00:02Z",
                },
              ],
            },
          ],
        });
      },
    });
    expect(fetchedLogs).toBe(false);
    expect(activeView?.steps.map((step) => ({ name: step.name, status: step.status }))).toEqual([
      { name: "Set up job", status: "completed" },
      { name: "Run tests", status: "in_progress" },
    ]);
  });
});
