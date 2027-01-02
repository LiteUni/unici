import { describe, expect, it } from "vitest";
import {
  applyScheduledTargetsOverlay,
  parseNixEvalJobsOutput,
} from "../../packages/shared/src/nix/eval.ts";

describe("parseNixEvalJobsOutput", () => {
  it("parses nix-eval-jobs JSONL output including cache status and constituents", () => {
    const raw = [
      JSON.stringify({
        attr: "packages.x86_64-linux.hello",
        system: "x86_64-linux",
        drvPath: "/nix/store/aaa-hello.drv",
        name: "hello-1.0",
        outputs: { out: "/nix/store/bbb-hello", dev: "/nix/store/ccc-hello-dev" },
        cacheStatus: "cached",
        constituents: ["/nix/store/000-dep.drv"],
      }),
      JSON.stringify({
        attrPath: ["checks", "aarch64-darwin", "smoke"],
        system: "aarch64-darwin",
        drvPath: "/nix/store/ddd-smoke.drv",
        name: "smoke",
        outputs: { out: "/nix/store/eee-smoke" },
        isCached: false,
      }),
      JSON.stringify({
        attr: "packages.x86_64-linux.broken",
        error: "attribute 'missing' missing",
      }),
    ].join("\n");

    const parsed = parseNixEvalJobsOutput(raw);
    expect(parsed.builds).toEqual([
      {
        attrPath: "packages.x86_64-linux.hello",
        system: "x86_64-linux",
        drvPath: "/nix/store/aaa-hello.drv",
        nixName: "hello-1.0",
        isCached: true,
        priority: 100,
        dependsOnDrvPaths: ["/nix/store/000-dep.drv"],
        outputs: [
          { name: "out", outPath: "/nix/store/bbb-hello" },
          { name: "dev", outPath: "/nix/store/ccc-hello-dev" },
        ],
      },
      {
        attrPath: "checks.aarch64-darwin.smoke",
        system: "aarch64-darwin",
        drvPath: "/nix/store/ddd-smoke.drv",
        nixName: "smoke",
        isCached: false,
        priority: 100,
        dependsOnDrvPaths: [],
        outputs: [{ name: "out", outPath: "/nix/store/eee-smoke" }],
      },
    ]);
    expect(parsed.errors).toEqual([
      { attrPath: "packages.x86_64-linux.broken", error: "attribute 'missing' missing" },
    ]);
  });

  it("parses pre-evaluated ingest build plan JSON arrays", () => {
    const raw = JSON.stringify([
      {
        attrPath: "packages.x86_64-linux.app",
        system: "x86_64-linux",
        drvPath: "/nix/store/app.drv",
        nixName: "app-2.0",
        isCached: false,
        outputs: [{ name: "out", outPath: "/nix/store/app" }],
      },
    ]);

    const parsed = parseNixEvalJobsOutput(raw);
    expect(parsed.errors).toEqual([]);
    expect(parsed.builds).toHaveLength(1);
    expect(parsed.builds[0]?.nixName).toBe("app-2.0");
    expect(parsed.builds[0]?.dependsOnDrvPaths).toEqual([]);
  });

  it("parses nix-actions candidate and scheduled target JSON arrays and rejects incomplete entries", () => {
    const raw = JSON.stringify([
      {
        name: "pkg-a",
        system: "x86_64-linux",
        outputPath: "/nix/store/aaa-pkg-a",
      },
      {
        name: "pkg-b",
        system: "aarch64-darwin",
        outputPath: "/nix/store/bbb-pkg-b",
        cacheStatus: "cached",
      },
    ]);

    const parsed = parseNixEvalJobsOutput(raw);
    expect(parsed.errors).toEqual([]);
    expect(parsed.builds).toEqual([
      {
        attrPath: "pkg-a",
        system: "x86_64-linux",
        drvPath: "/nix/store/aaa-pkg-a",
        nixName: "pkg-a",
        isCached: false,
        priority: 100,
        dependsOnDrvPaths: [],
        outputs: [{ name: "out", outPath: "/nix/store/aaa-pkg-a" }],
      },
      {
        attrPath: "pkg-b",
        system: "aarch64-darwin",
        drvPath: "/nix/store/bbb-pkg-b",
        nixName: "pkg-b",
        isCached: true,
        priority: 100,
        dependsOnDrvPaths: [],
        outputs: [{ name: "out", outPath: "/nix/store/bbb-pkg-b" }],
      },
    ]);

    expect(() =>
      parseNixEvalJobsOutput(JSON.stringify([{ name: "broken", system: "x86_64-linux" }])),
    ).toThrow('Invalid nix-eval-jobs entry for "<unknown>"');
  });

  it("merges multi-output targets sharing drvPath and overlays scheduled targets", () => {
    const candidates = parseNixEvalJobsOutput(
      JSON.stringify([
        {
          attrPath: "packages.x86_64-linux.hello",
          outputName: "out",
          name: "hello-1.0",
          system: "x86_64-linux",
          drvPath: "/nix/store/hello.drv",
          outputPath: "/nix/store/hello-out",
          cacheStatus: "cached",
          constituents: ["/nix/store/dep1.drv"],
        },
        {
          attrPath: "packages.x86_64-linux.hello",
          outputName: "dev",
          name: "hello-1.0",
          system: "x86_64-linux",
          drvPath: "/nix/store/hello.drv",
          outputPath: "/nix/store/hello-dev",
          cacheStatus: "notBuilt",
          constituents: ["/nix/store/dep1.drv", "/nix/store/dep2.drv"],
        },
        {
          attrPath: "packages.x86_64-linux.hello",
          outputName: "out",
          name: "hello-1.0",
          system: "x86_64-linux",
          drvPath: "/nix/store/hello.drv",
          outputPath: "/nix/store/hello-out",
          cacheStatus: "cached",
        },
        {
          attrPath: "packages.x86_64-linux.cached-only",
          outputName: "out",
          name: "cached-1.0",
          system: "x86_64-linux",
          drvPath: "/nix/store/cached.drv",
          outputPath: "/nix/store/cached-out",
        },
      ]),
    );
    expect(candidates.errors).toEqual([]);
    expect(candidates.builds).toEqual([
      {
        attrPath: "packages.x86_64-linux.hello",
        system: "x86_64-linux",
        drvPath: "/nix/store/hello.drv",
        nixName: "hello-1.0",
        isCached: false,
        priority: 100,
        dependsOnDrvPaths: ["/nix/store/dep1.drv", "/nix/store/dep2.drv"],
        outputs: [
          { name: "out", outPath: "/nix/store/hello-out" },
          { name: "dev", outPath: "/nix/store/hello-dev" },
        ],
      },
      {
        attrPath: "packages.x86_64-linux.cached-only",
        system: "x86_64-linux",
        drvPath: "/nix/store/cached.drv",
        nixName: "cached-1.0",
        isCached: false,
        priority: 100,
        dependsOnDrvPaths: [],
        outputs: [{ name: "out", outPath: "/nix/store/cached-out" }],
      },
    ]);

    const scheduled = parseNixEvalJobsOutput(
      JSON.stringify([
        {
          attrPath: "packages.x86_64-linux.hello",
          outputName: "out",
          name: "hello-1.0",
          system: "x86_64-linux",
          drvPath: "/nix/store/hello-other-drv.drv",
          outputPath: "/nix/store/hello-out",
          cacheStatus: "cached",
        },
        {
          attrPath: "packages.aarch64-darwin.extra",
          outputName: "out",
          name: "extra-1.0",
          system: "aarch64-darwin",
          drvPath: "/nix/store/extra.drv",
          outputPath: "/nix/store/extra-out",
          cacheStatus: "cached",
        },
      ]),
    );
    const overlaid = applyScheduledTargetsOverlay(candidates.builds, scheduled.builds);
    expect(overlaid).toEqual([
      { ...candidates.builds[0]!, isCached: false },
      { ...candidates.builds[1]!, isCached: true },
      { ...scheduled.builds[1]!, isCached: false },
    ]);
  });
});
