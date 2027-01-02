import type {
  AttemptStatus,
  BuildStatus,
  EvaluationStatus,
  FailureKind,
  ForgeKind,
  SpindleWorkflowStatus,
  TrustTier,
} from "@unici/shared";
import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { preferences } from "../theme/preferences.ts";

export type StatusTone = "success" | "critical" | "caution" | "attention" | "neutral";

export type AnyStatus =
  | BuildStatus
  | EvaluationStatus
  | AttemptStatus
  | FailureKind
  | SpindleWorkflowStatus;

export interface StatusMeta {
  label: string;
  tone: StatusTone;
  glyph: string;
}

// Glyphs are limited to the subset bundled in @winonweb/tokens for cross-platform rendering
export const iconGlyphs = {
  navigation: "\uE700",
  home: "\uE80F",
  folder: "\uE8B7",
  play: "\uE768",
  pause: "\uE769",
  infrastructure: "\uE9D9",
  settings: "\uE713",
  search: "\uE721",
  refresh: "\uE72C",
  sync: "\uE895",
  sun: "\uE706",
  moon: "\uE708",
  color: "\uE790",
  checkFilled: "\uF13E",
  check: "\uE73E",
  dismissFilled: "\uF13D",
  dismiss: "\uE711",
  important: "\uE8C9",
  info: "\uE946",
  clock: "\uE823",
  spinner: "\uF16A",
  circle: "\uE915",
  circleFilled: "\uF136",
  copy: "\uE8C8",
  link: "\uE71B",
  cache: "\uE7B8",
  table: "\uE80A",
  grid: "\uF0E2",
  list: "\uE8FD",
  tree: "\uE8C4",
  document: "\uE8A5",
  chevronDown: "\uE70D",
  chevronUp: "\uE70E",
  chevronLeft: "\uE973",
  chevronRight: "\uE974",
  globe: "\uE774",
  lock: "\uE72E",
  eye: "\uF78D",
  share: "\uE72D",
  dataArea: "\uE9D2",
  ledger: "\uE8EF",
  options: "\uE9E9",
  swap: "\uE8AB",
  calendarClock: "\uEC92",
} as const;

const statusMetaTable: Record<AnyStatus, StatusMeta> = {
  cached: { label: "Cached", tone: "success", glyph: iconGlyphs.cache },
  succeeded: { label: "Succeeded", tone: "success", glyph: iconGlyphs.checkFilled },
  success: { label: "Success", tone: "success", glyph: iconGlyphs.checkFilled },
  failed: { label: "Failed", tone: "critical", glyph: iconGlyphs.dismissFilled },
  failed_build: { label: "Failed", tone: "critical", glyph: iconGlyphs.dismissFilled },
  build_error: { label: "Build error", tone: "critical", glyph: iconGlyphs.dismissFilled },
  dependency_failed: { label: "Dep failed", tone: "critical", glyph: iconGlyphs.dismissFilled },
  infra_error: { label: "Infra error", tone: "caution", glyph: iconGlyphs.important },
  aborted_infra: { label: "Infra abort", tone: "caution", glyph: iconGlyphs.important },
  timeout: { label: "Timeout", tone: "caution", glyph: iconGlyphs.clock },
  running: { label: "Running", tone: "attention", glyph: iconGlyphs.spinner },
  dispatched: { label: "Dispatched", tone: "attention", glyph: iconGlyphs.sync },
  queued: { label: "Queued", tone: "neutral", glyph: iconGlyphs.clock },
  pending: { label: "Pending", tone: "neutral", glyph: iconGlyphs.clock },
  blocked: { label: "Blocked", tone: "caution", glyph: iconGlyphs.pause },
  cancelled: { label: "Cancelled", tone: "neutral", glyph: iconGlyphs.dismiss },
  runner_not_acquired: {
    label: "No runner",
    tone: "caution",
    glyph: iconGlyphs.important,
  },
  execution_timeout: {
    label: "Timeout",
    tone: "caution",
    glyph: iconGlyphs.clock,
  },
  runner_lost: { label: "Runner lost", tone: "caution", glyph: iconGlyphs.important },
  oom: { label: "Out of memory", tone: "caution", glyph: iconGlyphs.important },
  enospc: { label: "Disk full", tone: "caution", glyph: iconGlyphs.important },
  substituter_error: {
    label: "Cache error",
    tone: "caution",
    glyph: iconGlyphs.cache,
  },
  drv_failed: { label: "Build failed", tone: "critical", glyph: iconGlyphs.dismissFilled },
  dispatch_error: { label: "Dispatch error", tone: "caution", glyph: iconGlyphs.important },
};

export function getStatusMeta(status: AnyStatus, isCached?: boolean): StatusMeta {
  if (status === "succeeded" && isCached) {
    return statusMetaTable.cached;
  }
  return statusMetaTable[status];
}

export function formatForgeLabel(forge: ForgeKind): string {
  switch (forge) {
    case "github":
      return "GitHub";
    case "tangled":
      return "Tangled";
    case "other":
      return "Other";
  }
}

export function formatTrustTier(tier: TrustTier): string {
  return tier === "trusted_only" ? "Trusted only" : "Ephemeral sandboxed";
}

const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

export function formatTimestamp(ms: number | string | null | undefined): string {
  if (ms === null || ms === undefined) {
    return "—";
  }
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return dateTimeFormatter.format(date);
}

export function formatRelativeTime(ms: number | string | null | undefined): string {
  if (ms === null || ms === undefined) {
    return "—";
  }
  const ts = typeof ms === "number" ? ms : Date.parse(ms);
  if (!Number.isFinite(ts)) {
    return "—";
  }
  const diffSec = Math.round((ts - Date.now()) / 1000);
  const absSec = Math.abs(diffSec);
  if (absSec < 5) {
    return "just now";
  }
  if (absSec < 60) {
    return diffSec < 0 ? `${absSec}s ago` : `in ${absSec}s`;
  }
  const mins = Math.round(absSec / 60);
  if (mins < 60) {
    return diffSec < 0 ? `${mins}m ago` : `in ${mins}m`;
  }
  const hours = Math.round(mins / 60);
  if (hours < 24) {
    return diffSec < 0 ? `${hours}h ago` : `in ${hours}h`;
  }
  const days = Math.round(hours / 24);
  return diffSec < 0 ? `${days}d ago` : `in ${days}d`;
}

export function formatDuration(
  startMs: number | string | null | undefined,
  endMs: number | string | null | undefined,
): string {
  if (startMs === null || startMs === undefined) {
    return "—";
  }
  const start = typeof startMs === "number" ? startMs : Date.parse(startMs);
  const end =
    endMs === null || endMs === undefined
      ? Date.now()
      : typeof endMs === "number"
        ? endMs
        : Date.parse(endMs);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return "—";
  }
  const totalSec = Math.max(0, Math.round((end - start) / 1000));
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return `${mins}m ${secs}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${remMins}m`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "—";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function shortCommit(sha: string | null | undefined): string {
  if (!sha) {
    return "—";
  }
  return sha.length > 10 ? sha.slice(0, 10) : sha;
}

export function shortId(id: string | null | undefined): string {
  if (!id) {
    return "—";
  }
  return id.length > 12 ? id.slice(0, 8) : id;
}

export function WinIcon(props: { glyph: string; slot?: string; class?: string }): JSX.Element {
  return (
    <span
      slot={props.slot}
      class={props.class ? `win-glyph ${props.class}` : "win-glyph"}
      aria-hidden="true"
    >
      {props.glyph}
    </span>
  );
}

export function StatusBadge(props: {
  status: AnyStatus;
  isCached?: boolean;
  label?: string;
}): JSX.Element {
  const meta = () => getStatusMeta(props.status, props.isCached);
  return (
    <span class="status-badge" data-tone={meta().tone}>
      <WinIcon glyph={meta().glyph} />
      <span>{props.label ?? meta().label}</span>
    </span>
  );
}

export function BuildCountsInline(props: {
  counts: {
    cached: number;
    succeeded: number;
    failed: number;
    running: number;
    queued: number;
    blocked: number;
    total: number;
  };
}): JSX.Element {
  const items = () =>
    [
      { label: "cached", value: props.counts.cached, tone: "success" },
      { label: "ok", value: props.counts.succeeded, tone: "success" },
      { label: "fail", value: props.counts.failed, tone: "critical" },
      { label: "run", value: props.counts.running, tone: "attention" },
      { label: "queue", value: props.counts.queued, tone: "neutral" },
      { label: "block", value: props.counts.blocked, tone: "caution" },
    ].filter((entry) => entry.value > 0);

  return (
    <span class="counts-inline">
      <Show when={items().length > 0} fallback={<span class="count-chip">0 builds</span>}>
        <For each={items()}>
          {(entry) => (
            <span class="count-chip" data-tone={entry.tone}>
              {entry.value} {entry.label}
            </span>
          )}
        </For>
      </Show>
    </span>
  );
}

export function CopyButton(props: {
  text: string;
  label?: string;
  copiedLabel?: string;
  appearance?: "standard" | "accent" | "subtle";
}): JSX.Element {
  const [copied, setCopied] = createSignal(false);
  const [errorText, setErrorText] = createSignal<string | null>(null);

  let resetTimer: number | undefined;
  const scheduleReset = (): void => {
    if (resetTimer !== undefined) {
      window.clearTimeout(resetTimer);
    }
    resetTimer = window.setTimeout(() => {
      setCopied(false);
      setErrorText(null);
      resetTimer = undefined;
    }, 1800);
  };

  createEffect(
    () => props.text,
    () => {
      if (resetTimer !== undefined) {
        window.clearTimeout(resetTimer);
        resetTimer = undefined;
      }
      setCopied(false);
      setErrorText(null);
    },
  );

  onCleanup(() => {
    if (resetTimer !== undefined) {
      window.clearTimeout(resetTimer);
    }
  });

  async function handleCopy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(props.text);
      setErrorText(null);
      setCopied(true);
      scheduleReset();
    } catch {
      setCopied(false);
      setErrorText("Copy failed");
      scheduleReset();
    }
  }

  return (
    <>
      <win-button
        appearance={props.appearance ?? "standard"}
        onClick={() => {
          void handleCopy();
        }}
      >
        <WinIcon slot="icon" glyph={copied() ? iconGlyphs.check : iconGlyphs.copy} />
        {copied() ? (props.copiedLabel ?? "Copied") : (errorText() ?? props.label ?? "Copy")}
      </win-button>
      <span class="sr-only" aria-live="polite">
        {copied() ? (props.copiedLabel ?? "Copied to clipboard") : (errorText() ?? "")}
      </span>
    </>
  );
}

export function LoadingState(props: { label?: string }): JSX.Element {
  return (
    <div class="loading-state" role="status" aria-live="polite">
      <win-progress-ring label={props.label ?? "Loading"} />
      <span>{props.label ?? "Loading…"}</span>
    </div>
  );
}

export function ErrorBanner(props: {
  heading: string;
  error: unknown;
  onRetry?: () => void;
}): JSX.Element {
  const message = () => {
    if (props.error instanceof Error) {
      return props.error.message;
    }
    return String(props.error ?? "Request failed.");
  };

  return (
    <win-info-bar open severity="error" heading={props.heading} message={message()} no-close>
      <Show when={props.onRetry}>
        <win-button
          slot="action"
          onClick={() => {
            props.onRetry?.();
          }}
        >
          Try again
        </win-button>
      </Show>
    </win-info-bar>
  );
}

export function EmptyState(props: {
  heading: string;
  message: string;
  action?: JSX.Element;
}): JSX.Element {
  return (
    <div class="empty-state">
      <h3 class="empty-state-title">{props.heading}</h3>
      <p class="empty-state-body">{props.message}</p>
      <Show when={props.action}>{props.action}</Show>
    </div>
  );
}

function getWindowOrigin(): string {
  return typeof window !== "undefined" ? window.location.origin : "";
}

export function ShieldPreview(props: {
  shieldPath: string;
  linkPath: string;
  label: string;
}): JSX.Element {
  const markdown = () =>
    `[![${props.label}](${getWindowOrigin()}${props.shieldPath})](${getWindowOrigin()}${props.linkPath})`;

  return (
    <div class="shield-preview">
      <img class="shield-img" src={props.shieldPath} alt={`${props.label} status shield`} />
      <CopyButton text={markdown()} label="Copy badge Markdown" appearance="subtle" />
    </div>
  );
}

export function CodeBlock(props: { label: string; code: string; wrap?: boolean }): JSX.Element {
  const shouldWrap = () => props.wrap ?? preferences().wrapLogs;
  return (
    <div class="code-block" data-wrap={shouldWrap() ? "true" : "false"}>
      <div class="code-block-header">
        <span>{props.label}</span>
        <CopyButton text={props.code} label="Copy" appearance="subtle" />
      </div>
      <pre>{props.code}</pre>
    </div>
  );
}

// Helper for attaching lowercase custom events on WinOnWeb elements with automatic cleanup
export function bindWinEvents<T extends HTMLElement>(
  getEl: () => T | undefined,
  register: (el: T, signal: AbortSignal) => void,
): void {
  createEffect(getEl, (el) => {
    if (!el) {
      return;
    }
    const controller = new AbortController();
    register(el, controller.signal);
    return () => {
      controller.abort();
    };
  });
}
