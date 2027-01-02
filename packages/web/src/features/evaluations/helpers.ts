import type {
  Build,
  BuildStatus,
  EvalBinding,
  Evaluation,
  FlakeLockDiff,
  Project,
} from "@unici/shared";
import type { UiEvalDiffEntry, UiEvaluationDiff } from "@unici/shared";

export type EvalSectionKey = "changes" | "builds" | "workflows" | "flake" | "bindings";

export type EvalStatusFilter = "all" | "failing" | "changed" | "uncached" | BuildStatus;

export interface EvalBuildFilter {
  q: string;
  system: string;
  status: EvalStatusFilter;
}

export type EvalDiffGroupKey =
  | "newlyFailing"
  | "stillFailing"
  | "newlySucceeding"
  | "added"
  | "removed";

export interface EvalDiffRow {
  build: Build;
  previousStatus: BuildStatus | null;
}

export interface EvalDiffSection {
  key: EvalDiffGroupKey;
  label: string;
  tone: "critical" | "caution" | "success" | "attention" | "neutral";
  defaultExpanded: boolean;
  rows: EvalDiffRow[];
}

export interface SystemBreakdown {
  system: string;
  total: number;
  passed: number;
  failed: number;
  pending: number;
}

export interface BindingLinkItem {
  label: string;
  value: string;
  href: string | null;
  copyable: boolean;
}

export interface ResolvedBindingGroup {
  id: string;
  platform: EvalBinding["platform"];
  platformLabel: string;
  items: BindingLinkItem[];
}

export interface ForgeLinks {
  commitUrl: string | null;
  pullUrl: string | null;
  bindingGroups: ResolvedBindingGroup[];
}

export interface FlakeDiffRow {
  id: string;
  changeKind: "updated" | "added" | "removed";
  changeLabel: string;
  name: string;
  previousRev: string | null;
  currentRev: string | null;
  previousNarHash: string | null;
  currentNarHash: string | null;
  uri: string | null;
  uriHref: string | null;
}

export const evalStatusFilterOptions: readonly { value: EvalStatusFilter; label: string }[] = [
  { value: "all", label: "All statuses" },
  { value: "failing", label: "Failing" },
  { value: "changed", label: "Changed" },
  { value: "uncached", label: "Uncached" },
  { value: "running", label: "Running" },
  { value: "queued", label: "Queued" },
  { value: "blocked", label: "Blocked" },
  { value: "succeeded", label: "Succeeded" },
  { value: "cached", label: "Cached" },
  { value: "failed_build", label: "Failed build" },
  { value: "dependency_failed", label: "Dependency failed" },
  { value: "aborted_infra", label: "Infra abort" },
  { value: "cancelled", label: "Cancelled" },
];

const validEvalStatusFilters = new Set<string>(evalStatusFilterOptions.map((item) => item.value));
const validEvalSections = new Set<EvalSectionKey>([
  "changes",
  "builds",
  "workflows",
  "flake",
  "bindings",
]);

function hasUnsafeControlOrBackslash(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f || code === 92) {
      return true;
    }
  }
  return false;
}

export function safeHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || hasUnsafeControlOrBackslash(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.hostname.length === 0 || parsed.username !== "" || parsed.password !== "") {
    return null;
  }
  return parsed.href;
}

function isHexString(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const isDigit = code >= 48 && code <= 57;
    const isUpper = code >= 65 && code <= 70;
    const isLower = code >= 97 && code <= 102;
    if (!isDigit && !isUpper && !isLower) {
      return false;
    }
  }
  return true;
}

function isSafeSlugSegment(segment: string): boolean {
  if (segment.length === 0 || segment === "." || segment === "..") {
    return false;
  }
  for (let index = 0; index < segment.length; index += 1) {
    const code = segment.charCodeAt(index);
    const isAlphaNum =
      (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (!isAlphaNum && code !== 45 && code !== 46 && code !== 95) {
      return false;
    }
  }
  return true;
}

export function safeGithubRepoSlug(repoFullName: string | null | undefined): string | null {
  if (!repoFullName) {
    return null;
  }
  const parts = repoFullName.trim().split("/");
  if (parts.length !== 2) {
    return null;
  }
  const [owner, repo] = parts;
  if (!owner || !repo || !isSafeSlugSegment(owner) || !isSafeSlugSegment(repo)) {
    return null;
  }
  return `${owner}/${repo}`;
}

function extractGithubSlugFromUrl(repoUrl: string): string | null {
  const safe = safeHttpsUrl(repoUrl);
  if (!safe) {
    return null;
  }
  const parsed = new URL(safe);
  if (parsed.hostname.toLowerCase() !== "github.com") {
    return null;
  }
  let path = parsed.pathname;
  while (path.startsWith("/")) {
    path = path.slice(1);
  }
  while (path.endsWith("/")) {
    path = path.slice(0, -1);
  }
  const withoutGit = path.endsWith(".git") ? path.slice(0, -4) : path;
  return safeGithubRepoSlug(withoutGit);
}

export function resolveForgeLinks(
  project: Project,
  evaluation: Evaluation,
  bindings: readonly EvalBinding[],
): ForgeLinks {
  let commitUrl: string | null = null;
  let pullUrl: string | null = null;
  const bindingGroups: ResolvedBindingGroup[] = [];

  let fallbackGithubSlug = extractGithubSlugFromUrl(project.repoUrl);

  for (const binding of bindings) {
    if (binding.platform === "github") {
      const slug = safeGithubRepoSlug(binding.repoFullName) ?? fallbackGithubSlug;
      if (slug && !fallbackGithubSlug) {
        fallbackGithubSlug = slug;
      }
      const items: BindingLinkItem[] = [];
      if (binding.repoFullName) {
        items.push({
          label: "Repository",
          value: binding.repoFullName,
          href: slug ? safeHttpsUrl(`https://github.com/${slug}`) : null,
          copyable: true,
        });
      }
      if (binding.prNumber !== null && binding.prNumber > 0) {
        const href = slug
          ? safeHttpsUrl(`https://github.com/${slug}/pull/${binding.prNumber}`)
          : null;
        if (href && !pullUrl) {
          pullUrl = href;
        }
        items.push({
          label: "Pull request",
          value: `#${binding.prNumber}`,
          href,
          copyable: false,
        });
      }
      if (binding.workflowRunId) {
        const href = slug
          ? safeHttpsUrl(
              `https://github.com/${slug}/actions/runs/${encodeURIComponent(binding.workflowRunId)}`,
            )
          : null;
        items.push({
          label: "Workflow run",
          value: binding.workflowRunId,
          href,
          copyable: true,
        });
      }
      if (binding.checkSuiteId) {
        items.push({
          label: "Check suite",
          value: binding.checkSuiteId,
          href: null,
          copyable: true,
        });
      }
      if (binding.installationId) {
        items.push({
          label: "Installation",
          value: binding.installationId,
          href: null,
          copyable: true,
        });
      }
      if (binding.externalRef) {
        const safeRef = safeHttpsUrl(binding.externalRef);
        items.push({
          label: "External ref",
          value: binding.externalRef,
          href: safeRef,
          copyable: true,
        });
      }
      bindingGroups.push({
        id: binding.id,
        platform: "github",
        platformLabel: "GitHub",
        items,
      });
      continue;
    }

    const externalHref = safeHttpsUrl(binding.externalRef);
    const items: BindingLinkItem[] = [];
    if (binding.repoName) {
      items.push({
        label: "Repository",
        value: binding.repoName,
        href: null,
        copyable: true,
      });
    }
    if (binding.repoDid) {
      items.push({
        label: "Repository DID",
        value: binding.repoDid,
        href: null,
        copyable: true,
      });
    }
    if (binding.pipelineId) {
      items.push({
        label: "Pipeline",
        value: binding.pipelineId,
        href: externalHref,
        copyable: true,
      });
    }
    if (binding.pullRkey) {
      items.push({
        label: "Pull request",
        value: binding.pullRkey,
        href: null,
        copyable: true,
      });
    }
    if (binding.externalRef && !binding.pipelineId) {
      items.push({
        label: "External ref",
        value: binding.externalRef,
        href: externalHref,
        copyable: true,
      });
    }
    bindingGroups.push({
      id: binding.id,
      platform: "tangled",
      platformLabel: "Tangled",
      items,
    });
  }

  if (fallbackGithubSlug && isHexString(evaluation.commitSha)) {
    commitUrl = safeHttpsUrl(
      `https://github.com/${fallbackGithubSlug}/commit/${encodeURIComponent(evaluation.commitSha)}`,
    );
  } else {
    const safeRepo = safeHttpsUrl(project.repoUrl);
    if (safeRepo && project.forge === "tangled" && isHexString(evaluation.commitSha)) {
      const parsed = new URL(safeRepo);
      if (parsed.search === "" && parsed.hash === "") {
        const path = parsed.pathname.endsWith("/") ? parsed.pathname.slice(0, -1) : parsed.pathname;
        commitUrl = safeHttpsUrl(
          `${parsed.origin}${path}/commit/${encodeURIComponent(evaluation.commitSha)}`,
        );
      }
    }
  }

  return {
    commitUrl,
    pullUrl,
    bindingGroups,
  };
}

export function isFailingStatus(status: BuildStatus): boolean {
  return (
    status === "failed_build" ||
    status === "dependency_failed" ||
    status === "aborted_infra" ||
    status === "cancelled"
  );
}

export function isPassingStatus(status: BuildStatus): boolean {
  return status === "succeeded" || status === "cached";
}

export function matchesEvalBuildFilter(build: Build, filter: EvalBuildFilter): boolean {
  const query = filter.q.trim().toLowerCase();
  if (query.length > 0) {
    const matchesAttr = build.attrPath.toLowerCase().includes(query);
    const matchesName = build.nixName.toLowerCase().includes(query);
    if (!matchesAttr && !matchesName) {
      return false;
    }
  }
  if (filter.system.length > 0 && build.system !== filter.system) {
    return false;
  }
  switch (filter.status) {
    case "all":
      return true;
    case "failing":
      return isFailingStatus(build.status);
    case "changed":
      return true;
    case "uncached":
      return !build.isCached && build.status !== "cached";
    default:
      return build.status === filter.status;
  }
}

function toDiffRowsFromEntries(entries: readonly UiEvalDiffEntry[]): EvalDiffRow[] {
  return entries.map((entry) => ({
    build: entry.build,
    previousStatus: entry.previousStatus,
  }));
}

function toDiffRowsFromBuilds(builds: readonly Build[]): EvalDiffRow[] {
  return builds.map((build) => ({
    build,
    previousStatus: null,
  }));
}

export function createEvalDiffSections(diff: UiEvaluationDiff): EvalDiffSection[] {
  return [
    {
      key: "newlyFailing",
      label: "Newly failing",
      tone: "critical",
      defaultExpanded: diff.newlyFailing.length > 0,
      rows: toDiffRowsFromEntries(diff.newlyFailing),
    },
    {
      key: "stillFailing",
      label: "Still failing",
      tone: "caution",
      defaultExpanded: diff.newlyFailing.length === 0 && diff.stillFailing.length > 0,
      rows: toDiffRowsFromEntries(diff.stillFailing),
    },
    {
      key: "newlySucceeding",
      label: "Newly succeeding",
      tone: "success",
      defaultExpanded:
        diff.newlyFailing.length === 0 &&
        diff.stillFailing.length === 0 &&
        diff.newlySucceeding.length > 0,
      rows: toDiffRowsFromEntries(diff.newlySucceeding),
    },
    {
      key: "added",
      label: "Added",
      tone: "attention",
      defaultExpanded: false,
      rows: toDiffRowsFromBuilds(diff.added),
    },
    {
      key: "removed",
      label: "Removed",
      tone: "neutral",
      defaultExpanded: false,
      rows: toDiffRowsFromBuilds(diff.removed),
    },
  ];
}

export function filterEvalDiffSections(
  baseSections: readonly EvalDiffSection[],
  filter: EvalBuildFilter,
): EvalDiffSection[] {
  return baseSections.map((section) => ({
    ...section,
    rows:
      section.key === "stillFailing" && filter.status === "changed"
        ? []
        : section.rows.filter((row) => matchesEvalBuildFilter(row.build, filter)),
  }));
}

export function buildEvalDiffSections(
  diff: UiEvaluationDiff,
  filter: EvalBuildFilter,
): EvalDiffSection[] {
  return filterEvalDiffSections(createEvalDiffSections(diff), filter);
}

export function countRawDiffEntries(diff: UiEvaluationDiff): number {
  return (
    diff.newlyFailing.length +
    diff.stillFailing.length +
    diff.newlySucceeding.length +
    diff.added.length +
    diff.removed.length
  );
}

export function collectEvalSystems(builds: readonly Build[], removed: readonly Build[]): string[] {
  const seen = new Set<string>();
  for (const build of builds) {
    seen.add(build.system);
  }
  for (const build of removed) {
    seen.add(build.system);
  }
  return [...seen].toSorted((left, right) => left.localeCompare(right));
}

export function computeSystemBreakdowns(builds: readonly Build[]): SystemBreakdown[] {
  const bySystem = new Map<string, SystemBreakdown>();
  for (const build of builds) {
    let entry = bySystem.get(build.system);
    if (!entry) {
      entry = { system: build.system, total: 0, passed: 0, failed: 0, pending: 0 };
      bySystem.set(build.system, entry);
    }
    entry.total += 1;
    if (isPassingStatus(build.status)) {
      entry.passed += 1;
    } else if (isFailingStatus(build.status)) {
      entry.failed += 1;
    } else {
      entry.pending += 1;
    }
  }
  return [...bySystem.values()].toSorted((left, right) => left.system.localeCompare(right.system));
}

function readSingleParam(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === "string") {
    return value[0];
  }
  return "";
}

export function parseEvalSearchState(search: Record<string, unknown>): {
  filter: EvalBuildFilter;
  tab: EvalSectionKey;
} {
  const q = readSingleParam(search.q);
  const system = readSingleParam(search.system);
  const rawStatus = readSingleParam(search.status);
  const status: EvalStatusFilter = validEvalStatusFilters.has(rawStatus)
    ? (rawStatus as EvalStatusFilter)
    : "all";
  const rawTab = readSingleParam(search.tab);
  const tab: EvalSectionKey = validEvalSections.has(rawTab as EvalSectionKey)
    ? (rawTab as EvalSectionKey)
    : "changes";

  return {
    filter: { q, system, status },
    tab,
  };
}

export function buildEvalSearchParams(
  filter: EvalBuildFilter,
  tab: EvalSectionKey,
): Record<string, string | undefined> {
  return {
    q: filter.q.trim().length > 0 ? filter.q : undefined,
    system: filter.system.length > 0 ? filter.system : undefined,
    status: filter.status !== "all" ? filter.status : undefined,
    tab: tab !== "changes" ? tab : undefined,
  };
}

export function formatFlakeLockDiffRows(diff: FlakeLockDiff | null): FlakeDiffRow[] {
  if (!diff) {
    return [];
  }
  const rows: FlakeDiffRow[] = [];
  for (const item of diff.updated) {
    const uri = item.current.uri ?? item.previous.uri;
    rows.push({
      id: `updated:${item.name}`,
      changeKind: "updated",
      changeLabel: "Updated",
      name: item.name,
      previousRev: item.previous.rev,
      currentRev: item.current.rev,
      previousNarHash: item.previous.narHash,
      currentNarHash: item.current.narHash,
      uri,
      uriHref: safeHttpsUrl(uri),
    });
  }
  for (const item of diff.added) {
    rows.push({
      id: `added:${item.name}`,
      changeKind: "added",
      changeLabel: "Added",
      name: item.name,
      previousRev: null,
      currentRev: item.rev,
      previousNarHash: null,
      currentNarHash: item.narHash,
      uri: item.uri,
      uriHref: safeHttpsUrl(item.uri),
    });
  }
  for (const item of diff.removed) {
    rows.push({
      id: `removed:${item.name}`,
      changeKind: "removed",
      changeLabel: "Removed",
      name: item.name,
      previousRev: item.rev,
      currentRev: null,
      previousNarHash: item.narHash,
      currentNarHash: null,
      uri: item.uri,
      uriHref: safeHttpsUrl(item.uri),
    });
  }
  return rows;
}
