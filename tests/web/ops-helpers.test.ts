import type {
  UiInfrastructureResponse,
  UiProviderStatus,
} from "../../packages/shared/src/index.ts";
import { describe, expect, it } from "vitest";
import {
  formatCacheKind,
  formatCooldownCountdown,
  formatMemoryMb,
  formatProviderKind,
  formatTimeoutSec,
  isProviderCooldownActive,
  summarizeInfrastructure,
} from "../../packages/web/src/features/infrastructure/helpers.ts";
import {
  buildPipelineSearchParams,
  hasActivePipelineFilter,
  parsePipelineFilter,
} from "../../packages/web/src/features/pipelines/helpers.ts";
import {
  safeInstanceOriginUrl,
  validateAccentInput,
} from "../../packages/web/src/features/settings/helpers.ts";

function makeProvider(overrides: Partial<UiProviderStatus> = {}): UiProviderStatus {
  return {
    id: "circleci-main",
    kind: "circleci",
    enabled: true,
    configured: true,
    trustTiers: ["trusted_only"],
    systems: ["x86_64-linux"],
    allowedProjects: [],
    maxMemoryMb: 16384,
    maxDiskGb: 100,
    maxTimeoutSec: 3600,
    priority: 10,
    endpointOrigin: "https://circleci.com",
    cooldown: null,
    ...overrides,
  };
}

describe("pipelines helpers", () => {
  it("parses and serializes pipeline filters with safe defaults", () => {
    expect(parsePipelineFilter({ q: "demo", status: "running" })).toEqual({
      q: "demo",
      status: "running",
    });
    expect(parsePipelineFilter({ status: "unknown" })).toEqual({
      q: "",
      status: "all",
    });
    expect(buildPipelineSearchParams({ q: "  ", status: "all" })).toEqual({
      q: undefined,
      status: undefined,
    });
    expect(hasActivePipelineFilter({ q: "", status: "all" })).toBe(false);
    expect(hasActivePipelineFilter({ q: "abc", status: "all" })).toBe(true);
  });
});

describe("infrastructure helpers", () => {
  it("formats provider cooldown countdowns cleanly across units", () => {
    const now = 1_000_000;
    expect(formatCooldownCountdown(now, now)).toEqual({
      active: false,
      remainingSec: 0,
      label: "Expired",
    });
    expect(formatCooldownCountdown(now + 45_200, now)).toEqual({
      active: true,
      remainingSec: 46,
      label: "46s remaining",
    });
    expect(formatCooldownCountdown(now + 125_000, now)).toEqual({
      active: true,
      remainingSec: 125,
      label: "2m 05s remaining",
    });
    expect(formatCooldownCountdown(now + 3_720_000, now)).toEqual({
      active: true,
      remainingSec: 3720,
      label: "1h 02m remaining",
    });
  });

  it("formats provider specs and summarizes infrastructure state", () => {
    const now = 500_000;
    const cooling = makeProvider({
      id: "cnb-1",
      kind: "cnb",
      cooldown: { reason: "Rate limited", cooldownUntil: now + 60_000, updatedAt: now },
    });
    const ready = makeProvider({ id: "codemagic-1", kind: "codemagic" });
    const data: UiInfrastructureResponse = {
      activeAttempts: [],
      providers: [cooling, ready],
      caches: [
        {
          id: "cache-1",
          kind: "firn",
          priority: 10,
          origin: "https://cache.example",
          hasPublicKey: true,
          mainCache: "main",
          prStagingCache: "pr",
          allowPrStagingWrite: false,
          writeConfigured: true,
        },
      ],
      resourceLedger: [],
    };
    expect(isProviderCooldownActive(cooling, now)).toBe(true);
    expect(isProviderCooldownActive(cooling, now + 60_000)).toBe(false);
    expect(formatMemoryMb(16384)).toBe("16 GiB");
    expect(formatMemoryMb(512)).toBe("512 MiB");
    expect(formatTimeoutSec(3600)).toBe("1h");
    expect(formatTimeoutSec(90)).toBe("1m 30s");
    expect(formatProviderKind("codemagic")).toBe("Codemagic");
    expect(formatCacheKind("nix_http")).toBe("Nix HTTP");
    expect(summarizeInfrastructure(data, now)).toEqual({
      activeAttempts: 0,
      readyProviders: 1,
      coolingProviders: 1,
      caches: 1,
      escalatedJobs: 0,
    });
  });
});

describe("settings helpers", () => {
  it("validates custom accent hex inputs and instance URLs", () => {
    expect(validateAccentInput("0067C0")).toEqual({
      valid: true,
      normalized: "#0067c0",
      error: null,
    });
    expect(validateAccentInput("#107c10")).toEqual({
      valid: true,
      normalized: "#107c10",
      error: null,
    });
    expect(validateAccentInput("").valid).toBe(false);
    expect(validateAccentInput("#123").valid).toBe(false);
    expect(validateAccentInput("#zzzzzz").valid).toBe(false);

    expect(safeInstanceOriginUrl("https://ci.example")).toBe("https://ci.example/");
    expect(safeInstanceOriginUrl("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787/");
    expect(safeInstanceOriginUrl("javascript:alert(1)")).toBeNull();
    expect(safeInstanceOriginUrl("https://user:pass@ci.example")).toBeNull();
  });
});
