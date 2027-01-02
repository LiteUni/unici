import type {
  Build,
  EvalBinding,
  Evaluation,
  FlakeLockDiff,
  Project,
  UiEvaluationDiff,
} from "../../packages/shared/src/index.ts";
import { describe, expect, it } from "vitest";
import {
  buildEvalDiffSections,
  buildEvalSearchParams,
  collectEvalSystems,
  computeSystemBreakdowns,
  countRawDiffEntries,
  formatFlakeLockDiffRows,
  parseEvalSearchState,
  resolveForgeLinks,
  safeGithubRepoSlug,
  safeHttpsUrl,
} from "../../packages/web/src/features/evaluations/helpers.ts";

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "proj-1",
    slug: "acme/demo",
    displayName: "Demo",
    description: "",
    forge: "github",
    repoUrl: "https://github.com/acme/demo",
    defaultBranch: "main",
    visibility: "public",
    enabled: true,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeEvaluation(overrides: Partial<Evaluation> = {}): Evaluation {
  return {
    id: "eval-1",
    projectId: "proj-1",
    jobsetId: "js-1",
    commitSha: "0123456789abcdef",
    runSeq: 1,
    gitRef: "refs/heads/main",
    flakeRef: null,
    status: "succeeded",
    trustTier: "trusted_only",
    evalError: null,
    startedAt: 1000,
    finishedAt: 2000,
    createdAt: 1000,
    ...overrides,
  };
}

function makeBuild(overrides: Partial<Build> = {}): Build {
  return {
    id: "build-1",
    evaluationId: "eval-1",
    projectId: "proj-1",
    jobsetId: "js-1",
    attrPath: "packages.x86_64-linux.app",
    system: "x86_64-linux",
    drvPath: "/nix/store/aaa-app.drv",
    nixName: "app-1.0.0",
    status: "succeeded",
    trustTier: "trusted_only",
    priority: 100,
    isCached: false,
    dependsOnDrvPaths: [],
    currentAttemptId: null,
    outputs: [],
    createdAt: 1000,
    updatedAt: 2000,
    finishedAt: 2000,
    ...overrides,
  };
}

describe("evaluations helpers", () => {
  it("accepts only credential-free https URLs without control characters", () => {
    expect(safeHttpsUrl("https://github.com/acme/demo")).toBe("https://github.com/acme/demo");
    expect(safeHttpsUrl("http://github.com/acme/demo")).toBeNull();
    expect(safeHttpsUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpsUrl("https://user:pass@github.com/acme/demo")).toBeNull();
    expect(safeHttpsUrl("https://github.com/acme\\demo")).toBeNull();
    expect(safeHttpsUrl("https://github.com/acme/demo\n")).toBe("https://github.com/acme/demo");
    expect(safeHttpsUrl("https://github.com/acme/de\u0007mo")).toBeNull();
  });

  it("validates GitHub owner/repo slugs safely", () => {
    expect(safeGithubRepoSlug("acme/demo-repo")).toBe("acme/demo-repo");
    expect(safeGithubRepoSlug("acme/../demo")).toBeNull();
    expect(safeGithubRepoSlug("acme/demo/extra")).toBeNull();
    expect(safeGithubRepoSlug("acme/demo?x=1")).toBeNull();
  });

  it("resolves GitHub and Tangled forge links while rejecting unsafe refs", () => {
    const githubBindings: EvalBinding[] = [
      {
        id: "b1",
        evaluationId: "eval-1",
        platform: "github",
        repoFullName: "acme/demo",
        installationId: "42",
        checkSuiteId: "99",
        workflowRunId: "12345",
        prNumber: 7,
        externalRef: "javascript:alert(1)",
        createdAt: 1000,
      },
    ];
    const resolved = resolveForgeLinks(makeProject(), makeEvaluation(), githubBindings);
    expect(resolved.commitUrl).toBe("https://github.com/acme/demo/commit/0123456789abcdef");
    expect(resolved.pullUrl).toBe("https://github.com/acme/demo/pull/7");
    expect(
      resolved.bindingGroups[0]?.items.find((item) => item.label === "Workflow run")?.href,
    ).toBe("https://github.com/acme/demo/actions/runs/12345");
    expect(
      resolved.bindingGroups[0]?.items.find((item) => item.label === "External ref")?.href,
    ).toBeNull();

    const badSha = resolveForgeLinks(
      makeProject(),
      makeEvaluation({ commitSha: "not-a-sha!" }),
      githubBindings,
    );
    expect(badSha.commitUrl).toBeNull();

    const tangledLinks = resolveForgeLinks(
      makeProject({ forge: "tangled", repoUrl: "https://tangled.org/acme/demo" }),
      makeEvaluation(),
      [
        {
          id: "b2",
          evaluationId: "eval-1",
          platform: "tangled",
          repoDid: "did:plc:abc",
          repoName: "demo",
          pipelineId: "pipe-1",
          pullRkey: "rkey-1",
          externalRef: "https://tangled.org/acme/demo/pipelines/pipe-1",
          createdAt: 1000,
        },
      ],
    );
    expect(tangledLinks.commitUrl).toBe("https://tangled.org/acme/demo/commit/0123456789abcdef");
    expect(
      tangledLinks.bindingGroups[0]?.items.find((item) => item.label === "Pipeline")?.href,
    ).toBe("https://tangled.org/acme/demo/pipelines/pipe-1");
  });

  it("groups and filters evaluation diff sections accurately", () => {
    const diff: UiEvaluationDiff = {
      newlyFailing: [
        {
          build: makeBuild({ id: "b1", attrPath: "packages.alpha", status: "failed_build" }),
          previousStatus: "succeeded",
        },
      ],
      stillFailing: [
        {
          build: makeBuild({
            id: "b2",
            attrPath: "packages.beta",
            system: "aarch64-darwin",
            status: "dependency_failed",
          }),
          previousStatus: "dependency_failed",
        },
      ],
      newlySucceeding: [
        {
          build: makeBuild({ id: "b3", attrPath: "packages.gamma", status: "succeeded" }),
          previousStatus: "failed_build",
        },
      ],
      cached: [],
      succeeded: [],
      running: [],
      queued: [],
      blocked: [],
      added: [
        makeBuild({ id: "b4", attrPath: "packages.delta", status: "cached", isCached: true }),
      ],
      removed: [makeBuild({ id: "b5", attrPath: "packages.old", status: "succeeded" })],
    };

    expect(countRawDiffEntries(diff)).toBe(5);

    const allSections = buildEvalDiffSections(diff, { q: "", system: "", status: "all" });
    expect(allSections.find((s) => s.key === "newlyFailing")?.defaultExpanded).toBe(true);
    expect(allSections.find((s) => s.key === "stillFailing")?.defaultExpanded).toBe(false);
    expect(allSections.map((s) => s.rows.length)).toEqual([1, 1, 1, 1, 1]);

    const changedOnly = buildEvalDiffSections(diff, { q: "", system: "", status: "changed" });
    expect(changedOnly.find((s) => s.key === "stillFailing")?.rows).toHaveLength(0);
    expect(changedOnly.find((s) => s.key === "newlyFailing")?.rows).toHaveLength(1);

    const darwinOnly = buildEvalDiffSections(diff, {
      q: "beta",
      system: "aarch64-darwin",
      status: "failing",
    });
    expect(darwinOnly.filter((s) => s.rows.length > 0).map((s) => s.key)).toEqual(["stillFailing"]);
  });

  it("computes system breakdowns, search param state, and flake diff rows", () => {
    const builds = [
      makeBuild({ id: "b1", system: "x86_64-linux", status: "cached", isCached: true }),
      makeBuild({ id: "b2", system: "x86_64-linux", status: "failed_build" }),
      makeBuild({ id: "b3", system: "aarch64-linux", status: "running" }),
    ];
    expect(collectEvalSystems(builds, [makeBuild({ system: "aarch64-darwin" })])).toEqual([
      "aarch64-darwin",
      "aarch64-linux",
      "x86_64-linux",
    ]);
    expect(computeSystemBreakdowns(builds)).toEqual([
      { system: "aarch64-linux", total: 1, passed: 0, failed: 0, pending: 1 },
      { system: "x86_64-linux", total: 2, passed: 1, failed: 1, pending: 0 },
    ]);

    const parsed = parseEvalSearchState({
      q: "app",
      system: "x86_64-linux",
      status: "invalid-status",
      tab: "flake",
    });
    expect(parsed).toEqual({
      filter: { q: "app", system: "x86_64-linux", status: "all" },
      tab: "flake",
    });
    expect(buildEvalSearchParams({ q: "", system: "", status: "all" }, "changes")).toEqual({
      q: undefined,
      system: undefined,
      status: undefined,
      tab: undefined,
    });

    const flakeDiff: FlakeLockDiff = {
      updated: [
        {
          name: "nixpkgs",
          previous: {
            name: "nixpkgs",
            nodeKey: "nixpkgs",
            type: "github",
            uri: "https://github.com/NixOS/nixpkgs",
            rev: "aaa111",
            narHash: "sha256-old",
            ref: null,
            lastModified: null,
          },
          current: {
            name: "nixpkgs",
            nodeKey: "nixpkgs",
            type: "github",
            uri: "https://github.com/NixOS/nixpkgs",
            rev: "bbb222",
            narHash: "sha256-new",
            ref: null,
            lastModified: null,
          },
        },
      ],
      added: [],
      removed: [],
    };
    expect(formatFlakeLockDiffRows(flakeDiff)).toMatchObject([
      {
        changeKind: "updated",
        name: "nixpkgs",
        previousRev: "aaa111",
        currentRev: "bbb222",
        uriHref: "https://github.com/NixOS/nixpkgs",
      },
    ]);
  });
});
