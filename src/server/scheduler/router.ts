import type { Attempt, FailureKind, TrustTier } from "../../shared/protocol.ts";
import { signClaimToken } from "../crypto/hmac.ts";
import type { SqlDatabase } from "../db/database.ts";
import {
  completeAttempt,
  createAttempt,
  escalateResourceLedger,
  getProviderCooldown,
  getResourceLedgerEntry,
  setProviderCooldown,
} from "../db/repository.ts";
import { ProviderError, type ComputeProvider } from "../providers/provider.ts";

export const defaultProviderCooldownMs = 600_000;
export const defaultClaimTokenTtlSec = 7200;
export const defaultMaxDispatchAttempts = 3;
export const defaultBaseMemoryMb = 4096;
export const defaultBaseDiskGb = 30;
export const defaultBaseTimeoutSec = 1800;

export const memoryWatermarkMultiplier = 1.2;
export const diskWatermarkMultiplier = 1.2;
export const timeoutWatermarkMultiplier = 1.3;

export const retryableFailureKinds = new Set<FailureKind>([
  "runner_not_acquired",
  "execution_timeout",
  "runner_lost",
  "oom",
  "enospc",
  "substituter_error",
  "dispatch_error",
]);

export interface ResourceRequirements {
  requiredMemoryMb: number;
  requiredDiskGb: number;
  requiredTimeoutSec: number;
}

export interface RouteSelectionRequest {
  projectId: string;
  projectSlug?: string;
  attrPath: string;
  system: string;
  trustTier: TrustTier;
  requiredSystemFeatures?: readonly string[];
  baseMemoryMb?: number;
  baseDiskGb?: number;
  baseTimeoutSec?: number;
  nowMs?: number;
}

export interface RouteSelectionResult {
  requirements: ResourceRequirements;
  eligibleProviders: ComputeProvider[];
  rejected: Array<{ providerId: string; reason: string }>;
}

export interface DispatchFallbackInput {
  db: SqlDatabase;
  providers: readonly ComputeProvider[];
  claimSecret: string;
  serverUrl: string;
  buildId: string;
  evaluationId: string;
  projectId: string;
  projectSlug: string;
  attrPath: string;
  system: string;
  drvPath: string;
  gitRef?: string | null;
  commitSha?: string | null;
  trustTier: TrustTier;
  requiredSystemFeatures?: readonly string[];
  baseMemoryMb?: number;
  baseDiskGb?: number;
  baseTimeoutSec?: number;
  cooldownMs?: number;
  claimTokenTtlSec?: number;
  maxDispatchAttempts?: number;
  failedProviderIds?: readonly string[];
  nowMs?: number;
}

export type DispatchFallbackResult =
  | {
      dispatched: true;
      providerId: string;
      attempt: Attempt;
      externalRunId: string;
      claimToken: string;
      requirements: ResourceRequirements;
    }
  | {
      dispatched: false;
      reason: string;
      requirements: ResourceRequirements;
      triedProviderIds: string[];
      rejected: Array<{ providerId: string; reason: string }>;
    };

export async function computeResourceRequirements(
  db: SqlDatabase,
  params: {
    projectId: string;
    attrPath: string;
    system: string;
    baseMemoryMb?: number;
    baseDiskGb?: number;
    baseTimeoutSec?: number;
  },
): Promise<ResourceRequirements> {
  const baseMemoryMb = params.baseMemoryMb ?? defaultBaseMemoryMb;
  const baseDiskGb = params.baseDiskGb ?? defaultBaseDiskGb;
  const baseTimeoutSec = params.baseTimeoutSec ?? defaultBaseTimeoutSec;
  const ledger = await getResourceLedgerEntry(db, params.projectId, params.attrPath, params.system);
  if (!ledger) {
    return {
      requiredMemoryMb: baseMemoryMb,
      requiredDiskGb: baseDiskGb,
      requiredTimeoutSec: baseTimeoutSec,
    };
  }
  return {
    requiredMemoryMb: Math.max(
      baseMemoryMb,
      Math.ceil(ledger.minMemoryMb * memoryWatermarkMultiplier),
    ),
    requiredDiskGb: Math.max(baseDiskGb, Math.ceil(ledger.minDiskGb * diskWatermarkMultiplier)),
    requiredTimeoutSec: Math.max(
      baseTimeoutSec,
      Math.ceil(ledger.minTimeoutSec * timeoutWatermarkMultiplier),
    ),
  };
}

export async function escalateFailureResources(
  db: SqlDatabase,
  params: {
    projectId: string;
    attrPath: string;
    system: string;
    failureKind: FailureKind;
    observedMemoryMb?: number | null;
    observedDiskGb?: number | null;
    observedDurationSec?: number | null;
  },
): Promise<void> {
  const existing = await getResourceLedgerEntry(
    db,
    params.projectId,
    params.attrPath,
    params.system,
  );
  if (params.failureKind === "oom") {
    const baseline = Math.max(
      existing?.minMemoryMb ?? 0,
      params.observedMemoryMb ?? 0,
      defaultBaseMemoryMb,
    );
    await escalateResourceLedger(db, {
      projectId: params.projectId,
      attrPath: params.attrPath,
      system: params.system,
      minMemoryMb: Math.ceil(baseline * memoryWatermarkMultiplier),
      lastFailureKind: "oom",
    });
    return;
  }
  if (params.failureKind === "enospc") {
    const baseline = Math.max(
      existing?.minDiskGb ?? 0,
      params.observedDiskGb ?? 0,
      defaultBaseDiskGb,
    );
    await escalateResourceLedger(db, {
      projectId: params.projectId,
      attrPath: params.attrPath,
      system: params.system,
      minDiskGb: Math.ceil(baseline * diskWatermarkMultiplier),
      lastFailureKind: "enospc",
    });
    return;
  }
  if (params.failureKind === "execution_timeout") {
    const baseline = Math.max(
      existing?.minTimeoutSec ?? 0,
      params.observedDurationSec ?? 0,
      defaultBaseTimeoutSec,
    );
    await escalateResourceLedger(db, {
      projectId: params.projectId,
      attrPath: params.attrPath,
      system: params.system,
      minTimeoutSec: Math.ceil(baseline * timeoutWatermarkMultiplier),
      lastFailureKind: "execution_timeout",
    });
  }
}

export async function selectEligibleProviders(
  db: SqlDatabase,
  providers: readonly ComputeProvider[],
  request: RouteSelectionRequest,
): Promise<RouteSelectionResult> {
  const nowMs = request.nowMs ?? Date.now();
  const requirements = await computeResourceRequirements(db, {
    projectId: request.projectId,
    attrPath: request.attrPath,
    system: request.system,
    baseMemoryMb: request.baseMemoryMb,
    baseDiskGb: request.baseDiskGb,
    baseTimeoutSec: request.baseTimeoutSec,
  });
  const requiredFeatures = request.requiredSystemFeatures ?? [];
  const eligible: ComputeProvider[] = [];
  const rejected: Array<{ providerId: string; reason: string }> = [];

  for (const provider of providers) {
    // Layer 1: project scope, system compatibility, requiredSystemFeatures, and trustTier isolation
    if (provider.allowedProjects && provider.allowedProjects.length > 0) {
      const normalizedSlug = request.projectSlug?.trim().toLowerCase() ?? "";
      const projectAllowed =
        normalizedSlug.length > 0 &&
        provider.allowedProjects.some((entry) => entry.trim().toLowerCase() === normalizedSlug);
      if (!projectAllowed) {
        rejected.push({
          providerId: provider.id,
          reason: `project ${request.projectSlug ?? "<unknown>"} not allowed`,
        });
        continue;
      }
    }
    if (!provider.capabilities.systems.includes(request.system)) {
      rejected.push({ providerId: provider.id, reason: `unsupported system ${request.system}` });
      continue;
    }
    const supportedFeatures = provider.capabilities.requiredSystemFeatures ?? [];
    const missingFeature = requiredFeatures.find((feature) => !supportedFeatures.includes(feature));
    if (missingFeature !== undefined) {
      rejected.push({ providerId: provider.id, reason: `missing feature ${missingFeature}` });
      continue;
    }
    if (!provider.trustTier.includes(request.trustTier)) {
      rejected.push({
        providerId: provider.id,
        reason: `trust tier ${request.trustTier} not allowed`,
      });
      continue;
    }

    // Layer 2: resource_ledger watermark constraints
    if (provider.capabilities.maxMemoryMb < requirements.requiredMemoryMb) {
      rejected.push({
        providerId: provider.id,
        reason: `memory ${provider.capabilities.maxMemoryMb}MB < ${requirements.requiredMemoryMb}MB`,
      });
      continue;
    }
    if (provider.capabilities.maxDiskGb < requirements.requiredDiskGb) {
      rejected.push({
        providerId: provider.id,
        reason: `disk ${provider.capabilities.maxDiskGb}GB < ${requirements.requiredDiskGb}GB`,
      });
      continue;
    }
    if (provider.capabilities.maxTimeoutSec < requirements.requiredTimeoutSec) {
      rejected.push({
        providerId: provider.id,
        reason: `timeout ${provider.capabilities.maxTimeoutSec}s < ${requirements.requiredTimeoutSec}s`,
      });
      continue;
    }

    // Layer 3: active cooldown check before ordering by priority and cost
    const cooldown = await getProviderCooldown(db, provider.id);
    if (cooldown && cooldown.cooldownUntil > nowMs) {
      rejected.push({
        providerId: provider.id,
        reason: `cooldown until ${cooldown.cooldownUntil}`,
      });
      continue;
    }
    eligible.push(provider);
  }

  eligible.sort((left, right) => {
    const priorityDiff = left.capabilities.priority - right.capabilities.priority;
    if (priorityDiff !== 0) {
      return priorityDiff;
    }
    const leftCost = left.capabilities.costPerMinuteUsd ?? Number.POSITIVE_INFINITY;
    const rightCost = right.capabilities.costPerMinuteUsd ?? Number.POSITIVE_INFINITY;
    if (leftCost !== rightCost) {
      return leftCost - rightCost;
    }
    return left.id.localeCompare(right.id);
  });

  return {
    requirements,
    eligibleProviders: eligible,
    rejected,
  };
}

export async function dispatchFallback(
  input: DispatchFallbackInput,
): Promise<DispatchFallbackResult> {
  const nowMs = input.nowMs ?? Date.now();
  const cooldownMs = input.cooldownMs ?? defaultProviderCooldownMs;
  const claimTokenTtlSec = input.claimTokenTtlSec ?? defaultClaimTokenTtlSec;
  const selection = await selectEligibleProviders(input.db, input.providers, {
    projectId: input.projectId,
    projectSlug: input.projectSlug,
    attrPath: input.attrPath,
    system: input.system,
    trustTier: input.trustTier,
    requiredSystemFeatures: input.requiredSystemFeatures,
    baseMemoryMb: input.baseMemoryMb,
    baseDiskGb: input.baseDiskGb,
    baseTimeoutSec: input.baseTimeoutSec,
    nowMs,
  });

  if (selection.eligibleProviders.length === 0) {
    return {
      dispatched: false,
      reason: "no eligible provider available",
      requirements: selection.requirements,
      triedProviderIds: [],
      rejected: selection.rejected,
    };
  }

  const failedSet = new Set(input.failedProviderIds ?? []);
  const freshProviders = selection.eligibleProviders.filter(
    (provider) => !failedSet.has(provider.id),
  );
  // Exclude providers that already failed this build unless no other eligible provider exists
  const candidates = freshProviders.length > 0 ? freshProviders : selection.eligibleProviders;
  const maxDispatchAttempts = Math.max(input.maxDispatchAttempts ?? defaultMaxDispatchAttempts, 1);

  const triedProviderIds: string[] = [];
  for (const provider of candidates) {
    if (triedProviderIds.length >= maxDispatchAttempts) {
      break;
    }
    triedProviderIds.push(provider.id);
    const attempt = await createAttempt(input.db, {
      buildId: input.buildId,
      providerId: provider.id,
      memoryMbHint: selection.requirements.requiredMemoryMb,
      diskGbHint: selection.requirements.requiredDiskGb,
    });
    const expSec = Math.floor(nowMs / 1000) + claimTokenTtlSec;
    const claimToken = await signClaimToken({
      attemptId: attempt.id,
      exp: expSec,
      secret: input.claimSecret,
    });
    try {
      const dispatched = await provider.dispatch({
        attemptId: attempt.id,
        buildId: input.buildId,
        evaluationId: input.evaluationId,
        projectSlug: input.projectSlug,
        attrPath: input.attrPath,
        system: input.system,
        drvPath: input.drvPath,
        gitRef: input.gitRef,
        commitSha: input.commitSha,
        trustTier: input.trustTier,
        requiredMemoryMb: selection.requirements.requiredMemoryMb,
        requiredDiskGb: selection.requirements.requiredDiskGb,
        requiredTimeoutSec: selection.requirements.requiredTimeoutSec,
        serverUrl: input.serverUrl,
        claimToken,
      });
      await input.db.batch([
        {
          sql: "UPDATE attempts SET external_run_id = ?, runner_name = COALESCE(?, runner_name) WHERE id = ?",
          params: [dispatched.externalRunId, dispatched.runnerName ?? null, attempt.id],
        },
        {
          sql: "UPDATE builds SET status = 'running', current_attempt_id = ?, updated_at = ? WHERE id = ?",
          params: [attempt.id, nowMs, input.buildId],
        },
      ]);
      return {
        dispatched: true,
        providerId: provider.id,
        attempt: {
          ...attempt,
          externalRunId: dispatched.externalRunId,
          runnerName: dispatched.runnerName ?? attempt.runnerName,
        },
        externalRunId: dispatched.externalRunId,
        claimToken,
        requirements: selection.requirements,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await completeAttempt(input.db, {
        attemptId: attempt.id,
        status: "infra_error",
        failureKind: "dispatch_error",
        failureMessage: message,
        finishedAt: nowMs,
      });
      if (error instanceof ProviderError && error.retryable) {
        await setProviderCooldown(input.db, {
          providerId: provider.id,
          cooldownUntil: nowMs + cooldownMs,
          reason: error.httpStatus !== undefined ? `HTTP ${error.httpStatus}: ${message}` : message,
        });
      }
      selection.rejected.push({ providerId: provider.id, reason: message });
    }
  }

  return {
    dispatched: false,
    reason: "all eligible providers failed to dispatch",
    requirements: selection.requirements,
    triedProviderIds,
    rejected: selection.rejected,
  };
}
