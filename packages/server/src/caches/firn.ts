import { assertSafePathSegment, normalizeExternalApiBaseUrl } from "../http/url.ts";
import type { BinaryCache, CacheResolveContext, CacheWriteCredentials } from "./binary-cache.ts";

export interface FirnCacheConfig {
  id: string;
  baseUrl: string;
  publicKey?: string | null;
  priority?: number;
  mainRefs?: readonly string[];
  manualPushToken?: string | null;
  allowInsecureLocalhost?: boolean;
}

function matchesMainRef(gitRef: string | null | undefined, mainRefs: readonly string[]): boolean {
  if (!gitRef) {
    return false;
  }
  const normalized = gitRef.startsWith("refs/heads/") ? gitRef.slice("refs/heads/".length) : gitRef;
  return mainRefs.some((candidate) => {
    const cleanCandidate = candidate.startsWith("refs/heads/")
      ? candidate.slice("refs/heads/".length)
      : candidate;
    return candidate === gitRef || cleanCandidate === normalized;
  });
}

export function createFirnCache(config: FirnCacheConfig): BinaryCache {
  const baseUrl = normalizeExternalApiBaseUrl(config.baseUrl, `firn cache ${config.id}`, {
    allowInsecureLocalhost: config.allowInsecureLocalhost,
  });
  const priority = config.priority ?? 40;
  const publicKey = config.publicKey ?? null;
  const mainRefs = config.mainRefs ?? ["main", "master"];
  const manualPushToken = config.manualPushToken?.trim() || null;

  return {
    id: config.id,
    kind: "firn",
    priority,
    publicKey,

    resolveReadUrls(ctx: CacheResolveContext): string[] {
      const urls: string[] = [];
      if (
        ctx.prNumber !== null &&
        ctx.prNumber !== undefined &&
        Number.isInteger(ctx.prNumber) &&
        ctx.prNumber > 0 &&
        ctx.owner &&
        ctx.repo
      ) {
        const owner = assertSafePathSegment(ctx.owner, "firn PR owner");
        const repo = assertSafePathSegment(ctx.repo, "firn PR repo");
        // Overlay PR route is read first so pull requests read their staged closures before main
        urls.push(`${baseUrl}/pr/${owner}/${repo}/${ctx.prNumber}`);
      }
      urls.push(baseUrl);
      return urls;
    },

    async issueWriteCredentials(ctx: CacheResolveContext): Promise<CacheWriteCredentials | null> {
      if (manualPushToken === null) {
        return null;
      }
      // Upstream firn v1.5.0 MANUAL_TOKENS_JSON always writes to MAIN_SCOPE, so PRs stay strictly read-only
      if (ctx.trustTier !== "trusted_only" || !ctx.isMainRef) {
        return null;
      }
      if (ctx.prNumber !== null && ctx.prNumber !== undefined) {
        return null;
      }
      if (ctx.gitRef !== undefined && !matchesMainRef(ctx.gitRef, mainRefs)) {
        return null;
      }
      return {
        cacheId: config.id,
        kind: "firn",
        endpoint: baseUrl,
        cacheName: "main",
        token: manualPushToken,
        expiresAtSec: null,
        scope: "main",
      };
    },
  };
}
