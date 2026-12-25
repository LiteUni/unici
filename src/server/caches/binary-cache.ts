import type { CacheWriteCredentials, TrustTier } from "../../shared/protocol.ts";

export type { CacheWriteCredentials };

export interface CacheResolveContext {
  trustTier: TrustTier;
  isMainRef: boolean;
  owner?: string | null;
  repo?: string | null;
  prNumber?: number | null;
  gitRef?: string | null;
}

export interface BinaryCache {
  readonly id: string;
  readonly kind: "firn" | "attic" | "nix_http";
  readonly priority: number;
  readonly publicKey: string | null;
  resolveReadUrls(ctx: CacheResolveContext): string[];
  issueWriteCredentials(ctx: CacheResolveContext): Promise<CacheWriteCredentials | null>;
}
