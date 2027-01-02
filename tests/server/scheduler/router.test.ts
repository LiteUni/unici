import { describe, expect, it } from "vitest";
import {
  createNodeSqliteDatabase,
  runMigrations,
} from "../../../packages/server/src/db/node-sqlite.ts";
import {
  getProviderCooldown,
  getResourceLedgerEntry,
  upsertBuildPlan,
  upsertJobset,
  upsertProject,
  findOrCreateEvaluation,
} from "../../../packages/server/src/db/repository.ts";
import {
  ProviderError,
  type ComputeProvider,
} from "../../../packages/server/src/providers/provider.ts";
import {
  computeResourceRequirements,
  defaultProviderCooldownMs,
  dispatchFallback,
  escalateFailureResources,
  selectEligibleProviders,
} from "../../../packages/server/src/scheduler/router.ts";

async function setupDb() {
  const db = createNodeSqliteDatabase(":memory:");
  await runMigrations(db);
  const project = await upsertProject(db, {
    slug: "acme/widgets",
    displayName: "Widgets",
    forge: "github",
    repoUrl: "https://github.com/acme/widgets",
  });
  const jobset = await upsertJobset(db, { projectId: project.id, name: "main", branch: "main" });
  const { evaluation } = await findOrCreateEvaluation(db, {
    projectId: project.id,
    jobsetId: jobset.id,
    commitSha: "abc123",
    gitRef: "refs/heads/main",
    trustTier: "trusted_only",
  });
  const [build] = await upsertBuildPlan(db, {
    evaluationId: evaluation.id,
    projectId: project.id,
    jobsetId: jobset.id,
    trustTier: "trusted_only",
    builds: [
      {
        attrPath: "packages.x86_64-linux.app",
        system: "x86_64-linux",
        drvPath: "/nix/store/app.drv",
        nixName: "app",
        outputs: [{ name: "out", outPath: "/nix/store/app" }],
      },
    ],
  });
  return { db, project, jobset, evaluation, build: build! };
}

function makeProvider(overrides: Partial<ComputeProvider> & { id: string }): ComputeProvider {
  return {
    kind: "cnb",
    trustTier: ["trusted_only"],
    capabilities: {
      systems: ["x86_64-linux"],
      maxMemoryMb: 16_384,
      maxDiskGb: 80,
      maxTimeoutSec: 3600,
      priority: 50,
    },
    async dispatch() {
      return { externalRunId: `run-${overrides.id}` };
    },
    async cancel() {},
    ...overrides,
  };
}

describe("scheduler router", () => {
  it("enforces system, feature, and trustTier isolation for untrusted fork PRs", async () => {
    const { db, project } = await setupDb();
    const trustedOnly = makeProvider({
      id: "trusted",
      trustTier: ["trusted_only"],
      capabilities: {
        systems: ["x86_64-linux"],
        requiredSystemFeatures: ["kvm"],
        maxMemoryMb: 32_768,
        maxDiskGb: 100,
        maxTimeoutSec: 3600,
        priority: 1,
      },
    });
    const sandboxed = makeProvider({
      id: "sandbox",
      trustTier: ["ephemeral_sandboxed"],
      capabilities: {
        systems: ["x86_64-linux"],
        requiredSystemFeatures: ["kvm"],
        maxMemoryMb: 32_768,
        maxDiskGb: 100,
        maxTimeoutSec: 3600,
        priority: 20,
      },
    });
    const noKvm = makeProvider({
      id: "no-kvm",
      trustTier: ["ephemeral_sandboxed"],
    });

    const selection = await selectEligibleProviders(db, [trustedOnly, sandboxed, noKvm], {
      projectId: project.id,
      attrPath: "packages.x86_64-linux.vm",
      system: "x86_64-linux",
      trustTier: "ephemeral_sandboxed",
      requiredSystemFeatures: ["kvm"],
    });
    expect(selection.eligibleProviders.map((p) => p.id)).toEqual(["sandbox"]);
    expect(selection.rejected).toHaveLength(2);
  });

  it("applies resource_ledger watermark multipliers on escalation", async () => {
    const { db, project } = await setupDb();
    await escalateFailureResources(db, {
      projectId: project.id,
      attrPath: "packages.x86_64-linux.app",
      system: "x86_64-linux",
      failureKind: "oom",
      observedMemoryMb: 10_000,
    });
    await escalateFailureResources(db, {
      projectId: project.id,
      attrPath: "packages.x86_64-linux.app",
      system: "x86_64-linux",
      failureKind: "enospc",
      observedDiskGb: 50,
    });
    await escalateFailureResources(db, {
      projectId: project.id,
      attrPath: "packages.x86_64-linux.app",
      system: "x86_64-linux",
      failureKind: "execution_timeout",
      observedDurationSec: 2000,
    });

    const ledger = await getResourceLedgerEntry(
      db,
      project.id,
      "packages.x86_64-linux.app",
      "x86_64-linux",
    );
    expect(ledger?.minMemoryMb).toBe(12_000);
    expect(ledger?.minDiskGb).toBe(60);
    expect(ledger?.minTimeoutSec).toBe(2600);

    const req = await computeResourceRequirements(db, {
      projectId: project.id,
      attrPath: "packages.x86_64-linux.app",
      system: "x86_64-linux",
    });
    expect(req.requiredMemoryMb).toBe(14_400);
    expect(req.requiredDiskGb).toBe(72);
    expect(req.requiredTimeoutSec).toBe(3380);
  });

  it("cools down providers on 429/5xx and fails over to the next eligible provider", async () => {
    const { db, project, evaluation, build } = await setupDb();
    const nowMs = 1_700_000_000_000;
    const primary = makeProvider({
      id: "primary",
      capabilities: {
        systems: ["x86_64-linux"],
        maxMemoryMb: 16_384,
        maxDiskGb: 80,
        maxTimeoutSec: 3600,
        priority: 10,
      },
      async dispatch() {
        throw new ProviderError({
          providerId: "primary",
          httpStatus: 429,
          message: "too many requests",
        });
      },
    });
    const backup = makeProvider({
      id: "backup",
      capabilities: {
        systems: ["x86_64-linux"],
        maxMemoryMb: 16_384,
        maxDiskGb: 80,
        maxTimeoutSec: 3600,
        priority: 20,
      },
    });

    const result = await dispatchFallback({
      db,
      providers: [backup, primary],
      claimSecret: "super-secret",
      serverUrl: "https://ci.example.com",
      buildId: build.id,
      evaluationId: evaluation.id,
      projectId: project.id,
      projectSlug: project.slug,
      attrPath: build.attrPath,
      system: build.system,
      drvPath: build.drvPath,
      trustTier: "trusted_only",
      nowMs,
    });

    expect(result.dispatched).toBe(true);
    if (result.dispatched) {
      expect(result.providerId).toBe("backup");
      expect(result.externalRunId).toBe("run-backup");
    }

    const cooldown = await getProviderCooldown(db, "primary");
    expect(cooldown?.cooldownUntil).toBe(nowMs + defaultProviderCooldownMs);

    const nextSelection = await selectEligibleProviders(db, [primary, backup], {
      projectId: project.id,
      attrPath: build.attrPath,
      system: build.system,
      trustTier: "trusted_only",
      nowMs: nowMs + 60_000,
    });
    expect(nextSelection.eligibleProviders.map((p) => p.id)).toEqual(["backup"]);
  });

  it("caps dispatch attempts and skips previously failed providers when another is eligible", async () => {
    const { db, project, evaluation, build } = await setupDb();
    const called: string[] = [];
    const failing = (id: string, priority: number) =>
      makeProvider({
        id,
        capabilities: {
          systems: ["x86_64-linux"],
          maxMemoryMb: 16_384,
          maxDiskGb: 80,
          maxTimeoutSec: 3600,
          priority,
        },
        async dispatch() {
          called.push(id);
          throw new ProviderError({ providerId: id, message: "boom", retryable: false });
        },
      });
    const capResult = await dispatchFallback({
      db,
      providers: [failing("p1", 1), failing("p2", 2), failing("p3", 3), failing("p4", 4)],
      claimSecret: "super-secret",
      serverUrl: "https://ci.example.com",
      buildId: build.id,
      evaluationId: evaluation.id,
      projectId: project.id,
      projectSlug: project.slug,
      attrPath: build.attrPath,
      system: build.system,
      drvPath: build.drvPath,
      trustTier: "trusted_only",
      maxDispatchAttempts: 2,
    });
    expect(capResult.dispatched).toBe(false);
    expect(called).toEqual(["p1", "p2"]);

    const healthyBackup = makeProvider({
      id: "backup-healthy",
      capabilities: {
        systems: ["x86_64-linux"],
        maxMemoryMb: 16_384,
        maxDiskGb: 80,
        maxTimeoutSec: 3600,
        priority: 50,
      },
    });
    const preferFresh = await dispatchFallback({
      db,
      providers: [
        makeProvider({
          id: "already-failed",
          capabilities: {
            systems: ["x86_64-linux"],
            maxMemoryMb: 16_384,
            maxDiskGb: 80,
            maxTimeoutSec: 3600,
            priority: 1,
          },
        }),
        healthyBackup,
      ],
      claimSecret: "super-secret",
      serverUrl: "https://ci.example.com",
      buildId: build.id,
      evaluationId: evaluation.id,
      projectId: project.id,
      projectSlug: project.slug,
      attrPath: build.attrPath,
      system: build.system,
      drvPath: build.drvPath,
      trustTier: "trusted_only",
      failedProviderIds: ["already-failed"],
    });
    expect(preferFresh.dispatched).toBe(true);
    if (preferFresh.dispatched) {
      expect(preferFresh.providerId).toBe("backup-healthy");
    }
  });

  it("enforces case-insensitive allowedProjects scoping in selection and dispatch", async () => {
    const { db, project, evaluation, build } = await setupDb();
    const scopedToOther = makeProvider({
      id: "other-project",
      allowedProjects: ["other/repo"],
      capabilities: {
        systems: ["x86_64-linux"],
        maxMemoryMb: 16_384,
        maxDiskGb: 80,
        maxTimeoutSec: 3600,
        priority: 1,
      },
    });
    const scopedToAcme = makeProvider({
      id: "acme-only",
      allowedProjects: ["ACME/Widgets"],
      capabilities: {
        systems: ["x86_64-linux"],
        maxMemoryMb: 16_384,
        maxDiskGb: 80,
        maxTimeoutSec: 3600,
        priority: 5,
      },
    });
    const unscoped = makeProvider({
      id: "shared",
      capabilities: {
        systems: ["x86_64-linux"],
        maxMemoryMb: 16_384,
        maxDiskGb: 80,
        maxTimeoutSec: 3600,
        priority: 10,
      },
    });

    const selection = await selectEligibleProviders(db, [scopedToOther, scopedToAcme, unscoped], {
      projectId: project.id,
      projectSlug: "acme/widgets",
      attrPath: build.attrPath,
      system: build.system,
      trustTier: "trusted_only",
    });
    expect(selection.eligibleProviders.map((p) => p.id)).toEqual(["acme-only", "shared"]);
    expect(selection.rejected).toEqual([
      { providerId: "other-project", reason: "project acme/widgets not allowed" },
    ]);

    const dispatched = await dispatchFallback({
      db,
      providers: [scopedToOther, scopedToAcme],
      claimSecret: "super-secret",
      serverUrl: "https://ci.example.com",
      buildId: build.id,
      evaluationId: evaluation.id,
      projectId: project.id,
      projectSlug: "acme/widgets",
      attrPath: build.attrPath,
      system: build.system,
      drvPath: build.drvPath,
      trustTier: "trusted_only",
    });
    expect(dispatched.dispatched).toBe(true);
    if (dispatched.dispatched) {
      expect(dispatched.providerId).toBe("acme-only");
    }
  });
});
