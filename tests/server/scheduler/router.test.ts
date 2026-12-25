import { describe, expect, it } from "vitest";
import { createNodeSqliteDatabase, runMigrations } from "../../../src/server/db/node-sqlite.ts";
import {
  getProviderCooldown,
  getResourceLedgerEntry,
  upsertBuildPlan,
  upsertJobset,
  upsertProject,
  findOrCreateEvaluation,
} from "../../../src/server/db/repository.ts";
import { ProviderError, type ComputeProvider } from "../../../src/server/providers/provider.ts";
import {
  computeResourceRequirements,
  defaultProviderCooldownMs,
  dispatchFallback,
  escalateFailureResources,
  selectEligibleProviders,
} from "../../../src/server/scheduler/router.ts";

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
});
