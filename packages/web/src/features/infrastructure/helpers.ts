import type { UiCacheStatus, UiInfrastructureResponse, UiProviderStatus } from "@unici/shared";

export interface CooldownDisplay {
  active: boolean;
  remainingSec: number;
  label: string;
}

export function formatCooldownCountdown(cooldownUntilMs: number, nowMs: number): CooldownDisplay {
  const remainingMs = cooldownUntilMs - nowMs;
  if (remainingMs <= 0) {
    return {
      active: false,
      remainingSec: 0,
      label: "Expired",
    };
  }
  const totalSec = Math.ceil(remainingMs / 1000);
  if (totalSec < 60) {
    return {
      active: true,
      remainingSec: totalSec,
      label: `${totalSec}s remaining`,
    };
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return {
      active: true,
      remainingSec: totalSec,
      label: `${mins}m ${String(secs).padStart(2, "0")}s remaining`,
    };
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return {
    active: true,
    remainingSec: totalSec,
    label: `${hours}h ${String(remMins).padStart(2, "0")}m remaining`,
  };
}

export function isProviderCooldownActive(provider: UiProviderStatus, nowMs: number): boolean {
  if (!provider.cooldown) {
    return false;
  }
  return provider.cooldown.cooldownUntil > nowMs;
}

export function formatMemoryMb(memoryMb: number): string {
  if (!Number.isFinite(memoryMb) || memoryMb <= 0) {
    return "—";
  }
  if (memoryMb >= 1024) {
    return `${(memoryMb / 1024).toFixed(memoryMb % 1024 === 0 ? 0 : 1)} GiB`;
  }
  return `${memoryMb} MiB`;
}

export function formatTimeoutSec(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "—";
  }
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins < 60) {
    return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins === 0 ? `${hours}h` : `${hours}h ${remMins}m`;
}

export function formatProviderKind(kind: UiProviderStatus["kind"]): string {
  switch (kind) {
    case "circleci":
      return "CircleCI";
    case "codemagic":
      return "Codemagic";
    case "cnb":
      return "CNB";
  }
}

export function formatCacheKind(kind: UiCacheStatus["kind"]): string {
  switch (kind) {
    case "firn":
      return "Firn";
    case "attic":
      return "Attic";
    case "nix_http":
      return "Nix HTTP";
  }
}

export function summarizeInfrastructure(
  data: UiInfrastructureResponse,
  nowMs: number,
): {
  activeAttempts: number;
  readyProviders: number;
  coolingProviders: number;
  caches: number;
  escalatedJobs: number;
} {
  let readyProviders = 0;
  let coolingProviders = 0;
  for (const provider of data.providers) {
    if (isProviderCooldownActive(provider, nowMs)) {
      coolingProviders += 1;
    } else if (provider.enabled && provider.configured) {
      readyProviders += 1;
    }
  }
  return {
    activeAttempts: data.activeAttempts.length,
    readyProviders,
    coolingProviders,
    caches: data.caches.length,
    escalatedJobs: data.resourceLedger.length,
  };
}
