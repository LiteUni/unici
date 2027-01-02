import { normalizeExternalApiBaseUrl } from "../http/url.ts";
import type { BinaryCache, CacheWriteCredentials } from "./binary-cache.ts";

export interface NixHttpCacheConfig {
  id: string;
  url: string;
  publicKey?: string | null;
  priority?: number;
  allowInsecureLocalhost?: boolean;
}

export function createNixHttpCache(config: NixHttpCacheConfig): BinaryCache {
  const normalizedUrl = normalizeExternalApiBaseUrl(config.url, `nix http cache ${config.id}`, {
    allowInsecureLocalhost: config.allowInsecureLocalhost,
  });
  const priority = config.priority ?? 60;
  const publicKey = config.publicKey ?? null;

  return {
    id: config.id,
    kind: "nix_http",
    priority,
    publicKey,

    resolveReadUrls(): string[] {
      return [normalizedUrl];
    },

    async issueWriteCredentials(): Promise<CacheWriteCredentials | null> {
      return null;
    },
  };
}
