import { fetchGitHubActionsJobLogView } from "./archive.ts";
import type { HydratedGitHubActionsJob } from "./parser.ts";

const completedCacheTtlMs = 5 * 60_000;
const activeCacheTtlMs = 5_000;
const maxHydratedCacheEntries = 24;

export interface GitHubActionsJobHydrator {
  hydrate(params: {
    repoFullName: string;
    runId: string;
    runAttempt: number;
    jobKey: string;
    buildCreatedAtMs: number;
    token: string;
  }): Promise<HydratedGitHubActionsJob | null>;
  clearCache(): void;
}

export function createGitHubActionsJobHydrator(options?: {
  apiBaseUrl?: string;
  allowInsecureLocalhost?: boolean;
  fetchImpl?: typeof fetch;
  maxEntries?: number;
  now?: () => number;
}): GitHubActionsJobHydrator {
  const maxEntries = options?.maxEntries ?? maxHydratedCacheEntries;
  const now = options?.now ?? (() => Date.now());
  const cache = new Map<string, { value: HydratedGitHubActionsJob | null; expiresAtMs: number }>();
  const inflight = new Map<string, Promise<HydratedGitHubActionsJob | null>>();

  function store(key: string, value: HydratedGitHubActionsJob | null): void {
    const currentMs = now();
    if (cache.size >= maxEntries) {
      for (const [entryKey, entry] of cache) {
        if (entry.expiresAtMs <= currentMs) {
          cache.delete(entryKey);
        }
      }
      if (cache.size >= maxEntries) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) {
          cache.delete(oldestKey);
        }
      }
    }
    const ttlMs = value?.status === "completed" ? completedCacheTtlMs : activeCacheTtlMs;
    cache.set(key, { value, expiresAtMs: currentMs + ttlMs });
  }

  return {
    async hydrate(params): Promise<HydratedGitHubActionsJob | null> {
      const cacheKey = `${params.repoFullName.toLowerCase()}\0${params.runId}\0${params.runAttempt}\0${params.jobKey}`;
      const cached = cache.get(cacheKey);
      if (cached && cached.expiresAtMs > now()) {
        // Refresh insertion order so active entries stay cached longer
        cache.delete(cacheKey);
        cache.set(cacheKey, cached);
        return cached.value;
      }
      const existing = inflight.get(cacheKey);
      if (existing) {
        return existing;
      }
      const promise = fetchGitHubActionsJobLogView({
        ...params,
        apiBaseUrl: options?.apiBaseUrl,
        allowInsecureLocalhost: options?.allowInsecureLocalhost,
        fetchImpl: options?.fetchImpl,
      })
        .then((result) => {
          store(cacheKey, result);
          return result;
        })
        .finally(() => {
          inflight.delete(cacheKey);
        });
      inflight.set(cacheKey, promise);
      return promise;
    },
    clearCache(): void {
      cache.clear();
      inflight.clear();
    },
  };
}
