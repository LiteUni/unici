import type { Attempt } from "@unici/shared";
import type { JSX } from "@solidjs/web";
import type { WinSegmented } from "@winonweb/components/segmented.js";
import type { WinTextBox } from "@winonweb/components/text-box.js";
import type { WinToggleButton } from "@winonweb/components/toggle-button.js";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { encodeJobPath, fetchBuildDetail, fetchBuildLogs, hydraJsonUrl } from "../../api/client.ts";
import { createQuery } from "../../api/query.ts";
import { A, useLocation, useParams } from "../../router/index.tsx";
import { preferences, setShellMeta } from "../../theme/preferences.ts";
import {
  bindWinEvents,
  CodeBlock,
  CopyButton,
  EmptyState,
  ErrorBanner,
  formatBytes,
  formatDuration,
  formatTimestamp,
  formatTrustTier,
  getStatusMeta,
  iconGlyphs,
  LoadingState,
  shortId,
  StatusBadge,
  WinIcon,
} from "../../ui/controls.tsx";
import {
  appendLogChunks,
  createLogBuffer,
  filterLogLines,
  formatStreamCounts,
  getDisplayLogLines,
  isNonTerminalBuildStatus,
  safeLogDownloadUrl,
  shouldAutoScroll,
  type LogBuffer,
  type LogStreamFilter,
} from "./helpers.ts";
import "./builds.css";

const logPollIntervalMs = 1750;
const logPollBatchLimit = 25;
const streamOptions: readonly LogStreamFilter[] = ["all", "stdout", "stderr", "system"];

function openExternalSafe(url: string | null): void {
  if (!url) {
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

function attemptLabel(attempt: Attempt): string {
  return attempt.attemptNo === 1 ? "#1" : `#${attempt.attemptNo} Fallback`;
}

export function BuildDetailPage(): JSX.Element {
  const params = useParams<{ id: string }>();
  const location = useLocation();

  const buildId = createMemo(() => params.id ?? "");

  const [allLogsRequested, setAllLogsRequested] = createSignal(false);
  const [logBuffer, setLogBuffer] = createSignal<LogBuffer>(createLogBuffer());
  const [logTotalBytes, setLogTotalBytes] = createSignal(0);
  const [logTruncatedByServer, setLogTruncatedByServer] = createSignal(false);
  const [liveIsTerminal, setLiveIsTerminal] = createSignal(true);
  const [logPollError, setLogPollError] = createSignal<string | null>(null);
  const [searchQuery, setSearchQuery] = createSignal("");
  const [streamFilter, setStreamFilter] = createSignal<LogStreamFilter>("all");
  const [followTail, setFollowTail] = createSignal(true);
  const [wrapLines, setWrapLines] = createSignal(preferences().wrapLogs);
  const [reproCopyState, setReproCopyState] = createSignal<"idle" | "copied" | "error">("idle");

  const [consoleEl, setConsoleEl] = createSignal<HTMLDivElement>();
  const [searchEl, setSearchEl] = createSignal<WinTextBox>();
  const [streamEl, setStreamEl] = createSignal<WinSegmented>();
  const [followBtnEl, setFollowBtnEl] = createSignal<WinToggleButton>();
  const [wrapBtnEl, setWrapBtnEl] = createSignal<WinToggleButton>();

  let copyResetTimer: number | undefined;
  let ignoreScrollEvents = false;
  let lastSeededBuildKey = "";

  onCleanup(() => {
    if (copyResetTimer !== undefined) {
      window.clearTimeout(copyResetTimer);
    }
  });

  createEffect(buildId, () => {
    lastSeededBuildKey = "";
    setAllLogsRequested(false);
    setLogBuffer(createLogBuffer());
    setLogTotalBytes(0);
    setLogTruncatedByServer(false);
    setLiveIsTerminal(true);
    setLogPollError(null);
    setSearchQuery("");
    setStreamFilter("all");
    setFollowTail(true);
    setWrapLines(preferences().wrapLogs);
    setReproCopyState("idle");
  });

  const buildQuery = createQuery({
    key: () => ["build", buildId(), allLogsRequested() ? "all" : "tail"],
    enabled: () => buildId().length > 0,
    fetcher: async (signal) => {
      const mode: "all" | "tail" = allLogsRequested() ? "all" : "tail";
      const detail = await fetchBuildDetail(buildId(), { allLogs: mode === "all" }, signal);
      return { mode, detail };
    },
  });
  const buildDetail = () => buildQuery.data()?.detail;

  createEffect(
    () => ({
      data: buildDetail(),
      id: buildId(),
      pathname: location.pathname,
      search: location.search,
    }),
    ({ data, id, pathname, search }) => {
      const jsonUrl = hydraJsonUrl(pathname, search);
      if (!data) {
        setShellMeta({
          title: id ? `Build ${shortId(id)}` : "Build",
          breadcrumbs: [
            { label: "Projects", href: "/projects" },
            { label: id ? `Build ${shortId(id)}` : "Build" },
          ],
          jsonUrl,
          backHref: "/projects",
          onRefresh: () => {
            void buildQuery.refetch();
          },
        });
        return;
      }
      const evalHref = `/eval/${encodeURIComponent(data.evaluation.id)}`;
      setShellMeta({
        title: data.build.attrPath,
        breadcrumbs: [
          { label: "Projects", href: "/projects" },
          { label: data.project.slug, href: `/project/${encodeURIComponent(data.project.slug)}` },
          {
            label: data.jobset.name,
            href: `/jobset/${encodeURIComponent(data.project.slug)}/${encodeURIComponent(data.jobset.name)}`,
          },
          { label: `Eval ${shortId(data.evaluation.id)}`, href: evalHref },
          { label: data.build.attrPath },
        ],
        jsonUrl,
        backHref: evalHref,
        onRefresh: () => {
          void buildQuery.refetch();
        },
      });
    },
  );

  createEffect(
    () => buildQuery.data(),
    (entry) => {
      if (!entry) {
        return;
      }
      const { mode, detail: data } = entry;
      // Key on the mode bundled with the fetched payload so changing modes never latches stale data
      const seedKey = `${data.build.id}:${mode}`;
      if (lastSeededBuildKey !== seedKey) {
        lastSeededBuildKey = seedKey;
        setLogBuffer(createLogBuffer(data.logs.chunks));
        setLogTotalBytes(data.logs.totalBytes);
        setLogTruncatedByServer(data.logs.truncated);
        setLiveIsTerminal(data.logs.isTerminal || !isNonTerminalBuildStatus(data.build.status));
        return;
      }
      // Subsequent detail refreshes must not merge truncated tails into the buffer while the sequential poller runs
      setLogTotalBytes((prev) => Math.max(prev, data.logs.totalBytes));
      setLogTruncatedByServer((prev) => prev || data.logs.truncated);
      if (!isNonTerminalBuildStatus(data.build.status) && logBuffer().lastChunkId === 0) {
        setLogBuffer(createLogBuffer(data.logs.chunks));
        setLiveIsTerminal(true);
      }
    },
  );

  const isStreaming = createMemo(() => {
    const data = buildDetail();
    return Boolean(data) && !liveIsTerminal();
  });

  createEffect(
    () => ({
      id: buildId(),
      mode: allLogsRequested() ? "all" : "tail",
      active: isStreaming(),
    }),
    ({ id, active }) => {
      if (!active || !id || typeof window === "undefined") {
        return;
      }

      const controller = new AbortController();
      let inFlight = false;
      let disposed = false;

      const pollOnce = async (): Promise<void> => {
        if (disposed || inFlight || document.visibilityState !== "visible") {
          return;
        }
        inFlight = true;
        try {
          const afterId = logBuffer().lastChunkId;
          const response = await fetchBuildLogs(
            id,
            { afterId, limit: logPollBatchLimit },
            controller.signal,
          );
          if (disposed || controller.signal.aborted) {
            return;
          }
          setLogPollError(null);
          if (response.chunks.length > 0) {
            setLogBuffer((prev) => appendLogChunks(prev, response.chunks));
          }
          setLogTotalBytes((prev) => Math.max(prev, response.totalBytes));
          if (response.isTerminal && response.chunks.length < logPollBatchLimit) {
            setLiveIsTerminal(true);
            void buildQuery.refetch();
          }
        } catch (err) {
          if (
            disposed ||
            controller.signal.aborted ||
            (err instanceof DOMException && err.name === "AbortError")
          ) {
            return;
          }
          setLogPollError(err instanceof Error ? err.message : "Failed to poll build logs.");
        } finally {
          inFlight = false;
        }
      };

      const timerId = window.setInterval(() => {
        void pollOnce();
      }, logPollIntervalMs);

      const handleVisibilityChange = (): void => {
        if (document.visibilityState === "visible") {
          void pollOnce();
        }
      };
      document.addEventListener("visibilitychange", handleVisibilityChange);

      return () => {
        disposed = true;
        window.clearInterval(timerId);
        document.removeEventListener("visibilitychange", handleVisibilityChange);
        controller.abort();
      };
    },
  );

  const displayLines = createMemo(() => getDisplayLogLines(logBuffer()));
  const streamCounts = createMemo(() => formatStreamCounts(displayLines()));
  const filteredLines = createMemo(() =>
    filterLogLines(displayLines(), searchQuery(), streamFilter()),
  );

  createEffect(
    () => ({
      el: consoleEl(),
      count: filteredLines().length,
      lastChunkId: logBuffer().lastChunkId,
      tail: followTail(),
    }),
    ({ el, tail }) => {
      if (!el || !tail) {
        return;
      }
      ignoreScrollEvents = true;
      el.scrollTop = el.scrollHeight;
      window.requestAnimationFrame(() => {
        ignoreScrollEvents = false;
      });
    },
  );

  bindWinEvents(searchEl, (el, signal) => {
    el.addEventListener(
      "input",
      (event) => {
        setSearchQuery((event.currentTarget as WinTextBox).value ?? "");
      },
      { signal },
    );
  });

  bindWinEvents(streamEl, (el, signal) => {
    el.addEventListener(
      "selectionchanged",
      (event) => {
        const detail = (event as CustomEvent<{ item?: { value?: string } }>).detail;
        const val = detail.item?.value as LogStreamFilter | undefined;
        if (val && streamOptions.includes(val)) {
          setStreamFilter(val);
        }
      },
      { signal },
    );
  });

  bindWinEvents(followBtnEl, (el, signal) => {
    el.addEventListener(
      "change",
      (event) => {
        setFollowTail((event.currentTarget as WinToggleButton).checked);
      },
      { signal },
    );
  });

  bindWinEvents(wrapBtnEl, (el, signal) => {
    el.addEventListener(
      "change",
      (event) => {
        setWrapLines((event.currentTarget as WinToggleButton).checked);
      },
      { signal },
    );
  });

  createEffect(followTail, (checked) => {
    const el = followBtnEl();
    if (el && el.checked !== checked) {
      el.checked = checked;
    }
  });

  createEffect(wrapLines, (checked) => {
    const el = wrapBtnEl();
    if (el && el.checked !== checked) {
      el.checked = checked;
    }
  });

  function handleConsoleScroll(): void {
    if (ignoreScrollEvents) {
      return;
    }
    const el = consoleEl();
    if (!el) {
      return;
    }
    const nearBottom = shouldAutoScroll(el.scrollHeight, el.scrollTop, el.clientHeight);
    if (!nearBottom && followTail()) {
      setFollowTail(false);
    } else if (nearBottom && !followTail() && isStreaming()) {
      setFollowTail(true);
    }
  }

  async function handleCopyRepro(command: string): Promise<void> {
    if (copyResetTimer !== undefined) {
      window.clearTimeout(copyResetTimer);
    }
    try {
      await navigator.clipboard.writeText(command);
      setReproCopyState("copied");
    } catch {
      setReproCopyState("error");
    }
    copyResetTimer = window.setTimeout(() => {
      setReproCopyState("idle");
      copyResetTimer = undefined;
    }, 1800);
  }

  const orderedAttempts = createMemo(() => {
    const attempts = buildDetail()?.attempts ?? [];
    return [...attempts].toSorted((left, right) => left.attemptNo - right.attemptNo);
  });
  const jsonHref = createMemo(() => hydraJsonUrl(location.pathname, location.search));

  return (
    <div class="build-page">
      <Show when={buildQuery.isLoading()}>
        <LoadingState label="Loading build…" />
      </Show>

      <Show when={buildQuery.error()}>
        {(err) => (
          <ErrorBanner
            heading="Could not load build"
            error={err()}
            onRetry={() => {
              void buildQuery.refetch();
            }}
          />
        )}
      </Show>

      <Show when={buildDetail()}>
        {(data) => {
          const rawLogHref = () => safeLogDownloadUrl(data().rawLogUrl);
          const jobHref = () =>
            `/job/${encodeURIComponent(data().project.slug)}/${encodeURIComponent(data().jobset.name)}/${encodeJobPath(data().build.attrPath)}?system=${encodeURIComponent(data().build.system)}`;

          return (
            <>
              <win-command-bar
                class="build-command-bar"
                aria-label="Build actions"
                default-label-position="right"
              >
                <Show when={data().reproCommand}>
                  {(command) => (
                    <win-app-bar-button
                      icon={reproCopyState() === "copied" ? iconGlyphs.check : iconGlyphs.copy}
                      label={
                        reproCopyState() === "copied"
                          ? "Copied repro"
                          : reproCopyState() === "error"
                            ? "Copy failed"
                            : "Copy repro"
                      }
                      onClick={() => {
                        void handleCopyRepro(command());
                      }}
                    />
                  )}
                </Show>
                <Show when={rawLogHref()}>
                  {(href) => (
                    <win-app-bar-button
                      icon={iconGlyphs.document}
                      label="Raw log"
                      onClick={() => {
                        openExternalSafe(href());
                      }}
                    />
                  )}
                </Show>
                <Show when={logTruncatedByServer() && !allLogsRequested()}>
                  <win-app-bar-button
                    icon={iconGlyphs.sync}
                    label="Load full log"
                    onClick={() => {
                      setAllLogsRequested(true);
                    }}
                  />
                </Show>
                <win-app-bar-button
                  icon={iconGlyphs.refresh}
                  label="Refresh"
                  onClick={() => {
                    void buildQuery.refetch();
                  }}
                />
                <Show when={jsonHref()}>
                  {(href) => (
                    <win-app-bar-button
                      icon={iconGlyphs.link}
                      label="Hydra JSON"
                      onClick={() => {
                        openExternalSafe(href());
                      }}
                    />
                  )}
                </Show>
              </win-command-bar>

              <span class="sr-only" aria-live="polite">
                {reproCopyState() === "copied"
                  ? "Copied reproduction command to clipboard"
                  : reproCopyState() === "error"
                    ? "Failed to copy reproduction command"
                    : ""}
              </span>

              <Show when={data().build.trustTier === "ephemeral_sandboxed"}>
                <win-info-bar
                  open
                  severity="warning"
                  heading="Ephemeral sandboxed trust tier"
                  message="This build runs on an isolated ephemeral runner without trusted cache write credentials."
                  no-close
                />
              </Show>

              <div class="meta-strip">
                <div class="meta-pair">
                  <span class="meta-label">Status</span>
                  <StatusBadge status={data().build.status} isCached={data().build.isCached} />
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Job</span>
                  <A href={jobHref()} class="meta-value cell-primary">
                    {data().build.attrPath}
                  </A>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">System</span>
                  <span class="meta-value mono">{data().build.system}</span>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Package</span>
                  <span class="meta-value mono">{data().build.nixName}</span>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Trust</span>
                  <span class="meta-value">{formatTrustTier(data().build.trustTier)}</span>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Priority</span>
                  <span class="meta-value num">{data().build.priority}</span>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Started</span>
                  <span class="meta-value">{formatTimestamp(data().build.createdAt)}</span>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Duration</span>
                  <span class="meta-value">
                    {formatDuration(data().build.createdAt, data().build.finishedAt)}
                  </span>
                </div>
              </div>

              <div class="surface-panel">
                <dl class="kv-grid">
                  <div class="kv-item">
                    <dt>Derivation path</dt>
                    <dd class="build-inline-copy">
                      <span class="mono-wrap">{data().build.drvPath}</span>
                      <CopyButton text={data().build.drvPath} label="Copy" appearance="subtle" />
                    </dd>
                  </div>
                  <div class="kv-item">
                    <dt>Evaluation</dt>
                    <dd>
                      <A href={`/eval/${encodeURIComponent(data().evaluation.id)}`} class="mono">
                        Eval {shortId(data().evaluation.id)} (#{data().evaluation.runSeq})
                      </A>
                    </dd>
                  </div>
                </dl>
              </div>

              <Show when={data().reproCommand}>
                {(command) => <CodeBlock label="Reproduce locally" code={command()} />}
              </Show>

              <section class="section build-log-card">
                <div class="section-header">
                  <h2 class="section-title">Build log</h2>
                  <div class="section-actions">
                    <Show when={isStreaming()}>
                      <span class="build-stream-status" role="status" aria-live="polite">
                        <win-progress-ring class="build-stream-ring" label="Streaming build log" />
                        <span>Streaming logs…</span>
                      </span>
                    </Show>
                    <Show when={!isStreaming()}>
                      <span class="build-stream-status">{formatBytes(logTotalBytes())} total</span>
                    </Show>
                  </div>
                </div>

                <Show when={logTruncatedByServer()}>
                  <win-info-bar
                    open
                    severity="warning"
                    heading={
                      allLogsRequested() ? "Log truncated at server limit" : "Showing log preview"
                    }
                    message={
                      allLogsRequested()
                        ? "This log exceeds the inline viewer response cap. Open Raw log to inspect the complete output."
                        : "Later log lines were omitted from the initial payload to keep page loading fast."
                    }
                    no-close
                  >
                    <Show
                      when={!allLogsRequested()}
                      fallback={
                        <Show when={rawLogHref()}>
                          {(href) => (
                            <win-hyperlink-button
                              slot="action"
                              href={href()}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              Open raw log
                            </win-hyperlink-button>
                          )}
                        </Show>
                      }
                    >
                      <win-button
                        slot="action"
                        onClick={() => {
                          setAllLogsRequested(true);
                        }}
                      >
                        Load full log
                      </win-button>
                    </Show>
                  </win-info-bar>
                </Show>

                <Show when={logBuffer().trimmed}>
                  <win-info-bar
                    open
                    severity="informational"
                    heading="Older lines trimmed in view"
                    message={`Kept the newest ${logBuffer().lines.length.toLocaleString()} lines of the loaded ${logTruncatedByServer() ? "preview" : "log"} in memory (${logBuffer().droppedLines.toLocaleString()} older lines dropped). Open Raw log to inspect the complete output.`}
                    no-close
                  >
                    <Show when={rawLogHref()}>
                      {(href) => (
                        <win-hyperlink-button
                          slot="action"
                          href={href()}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          Open raw log
                        </win-hyperlink-button>
                      )}
                    </Show>
                  </win-info-bar>
                </Show>

                <Show when={logPollError()}>
                  {(pollErr) => (
                    <win-info-bar
                      open
                      severity="error"
                      heading="Log stream interrupted"
                      message={pollErr()}
                      no-close
                    >
                      <win-button
                        slot="action"
                        onClick={() => {
                          setLogPollError(null);
                          void buildQuery.refetch();
                        }}
                      >
                        Retry
                      </win-button>
                    </win-info-bar>
                  )}
                </Show>

                <div class="build-log-toolbar">
                  <div class="build-log-search-group">
                    <win-text-box
                      ref={setSearchEl}
                      class="build-log-search-box"
                      type="search"
                      header="Filter log lines"
                      placeholder="Substring match"
                      value={searchQuery()}
                    />
                    <win-segmented
                      ref={setStreamEl}
                      aria-label="Log stream filter"
                      selected-index={streamOptions.indexOf(streamFilter())}
                    >
                      <win-segmented-item value="all" selected={streamFilter() === "all"}>
                        {`All (${streamCounts().all})`}
                      </win-segmented-item>
                      <win-segmented-item value="stdout" selected={streamFilter() === "stdout"}>
                        {`stdout (${streamCounts().stdout})`}
                      </win-segmented-item>
                      <win-segmented-item value="stderr" selected={streamFilter() === "stderr"}>
                        {`stderr (${streamCounts().stderr})`}
                      </win-segmented-item>
                      <win-segmented-item value="system" selected={streamFilter() === "system"}>
                        {`system (${streamCounts().system})`}
                      </win-segmented-item>
                    </win-segmented>
                  </div>

                  <div class="build-log-controls">
                    <win-toggle-button ref={setFollowBtnEl} checked={followTail()}>
                      <WinIcon slot="icon" glyph={iconGlyphs.chevronDown} />
                      Follow tail
                    </win-toggle-button>
                    <win-toggle-button ref={setWrapBtnEl} checked={wrapLines()}>
                      <WinIcon slot="icon" glyph={iconGlyphs.list} />
                      Wrap lines
                    </win-toggle-button>
                  </div>
                </div>

                <Show
                  when={filteredLines().length > 0}
                  fallback={
                    <EmptyState
                      heading={
                        displayLines().length === 0
                          ? isStreaming()
                            ? "Waiting for log output"
                            : "No log lines recorded"
                          : "No matching log lines"
                      }
                      message={
                        displayLines().length === 0
                          ? isStreaming()
                            ? "Output will appear here automatically as chunks arrive."
                            : data().build.isCached
                              ? "This build was satisfied from a binary cache without running a builder."
                              : "No build log chunks were stored for this build."
                          : "Adjust or clear the line filter or stream selection to see more output."
                      }
                    />
                  }
                >
                  <div
                    ref={setConsoleEl}
                    class="build-log-console"
                    data-wrap={wrapLines() ? "true" : "false"}
                    role="log"
                    aria-label="Build output log"
                    onScroll={handleConsoleScroll}
                  >
                    <For each={filteredLines()}>
                      {(line) => (
                        <div class="build-log-line" data-stream={line.stream}>
                          <span class="build-log-line-num">{line.lineNumber}</span>
                          <span class="build-log-line-text">{line.text}</span>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>

                <div class="build-log-footer">
                  <span>
                    Showing {filteredLines().length.toLocaleString()} of{" "}
                    {displayLines().length.toLocaleString()} retained lines
                  </span>
                  <Show when={followTail() && isStreaming()}>
                    <span>Following newest lines</span>
                  </Show>
                  <Show when={!followTail() && isStreaming()}>
                    <span>Auto-scroll paused (scrolled up)</span>
                  </Show>
                </div>
              </section>

              <section class="section">
                <h2 class="section-title">Execution attempts</h2>
                <Show
                  when={orderedAttempts().length > 0}
                  fallback={
                    <EmptyState
                      heading="No execution attempts"
                      message={
                        data().build.isCached
                          ? "Cache hit satisfied this derivation without dispatching a runner."
                          : "No runner attempt has been dispatched for this build yet."
                      }
                    />
                  }
                >
                  <div class="build-attempts-list">
                    <For each={orderedAttempts()}>
                      {(attempt) => (
                        <article class="build-attempt-card">
                          <div class="build-attempt-header">
                            <span class="build-attempt-title">
                              <span>{attemptLabel(attempt)}</span>
                              <StatusBadge status={attempt.status} />
                              <Show when={attempt.failureKind}>
                                {(kind) => (
                                  <span class="status-badge" data-tone={getStatusMeta(kind()).tone}>
                                    {getStatusMeta(kind()).label}
                                  </span>
                                )}
                              </Show>
                            </span>
                            <span class="muted">
                              {formatDuration(attempt.startedAt, attempt.finishedAt)}
                            </span>
                          </div>

                          <Show when={attempt.failureKind || attempt.failureMessage}>
                            <win-info-bar
                              open
                              severity={attempt.status === "build_error" ? "error" : "warning"}
                              heading={
                                attempt.failureKind
                                  ? getStatusMeta(attempt.failureKind).label
                                  : "Attempt failed"
                              }
                              no-close
                            >
                              <Show when={attempt.failureMessage}>
                                {(msg) => (
                                  <>
                                    <div slot="action">
                                      <CopyButton text={msg()} label="Copy message" />
                                    </div>
                                    <p class="build-attempt-error">{msg()}</p>
                                  </>
                                )}
                              </Show>
                            </win-info-bar>
                          </Show>

                          <dl class="kv-grid">
                            <div class="kv-item">
                              <dt>Provider</dt>
                              <dd class="mono">{attempt.providerId ?? "—"}</dd>
                            </div>
                            <div class="kv-item">
                              <dt>Runner</dt>
                              <dd class="mono">{attempt.runnerName ?? "—"}</dd>
                            </div>
                            <div class="kv-item">
                              <dt>Exit code</dt>
                              <dd class="mono">
                                {attempt.exitCode !== null ? String(attempt.exitCode) : "—"}
                              </dd>
                            </div>
                            <div class="kv-item">
                              <dt>Resource hints</dt>
                              <dd class="mono">
                                {attempt.memoryMbHint !== null
                                  ? `${attempt.memoryMbHint} MiB RAM`
                                  : "default RAM"}{" "}
                                ·{" "}
                                {attempt.diskGbHint !== null
                                  ? `${attempt.diskGbHint} GiB disk`
                                  : "default disk"}
                              </dd>
                            </div>
                            <div class="kv-item">
                              <dt>Started</dt>
                              <dd>{formatTimestamp(attempt.startedAt)}</dd>
                            </div>
                            <div class="kv-item">
                              <dt>Last heartbeat</dt>
                              <dd>{formatTimestamp(attempt.lastHeartbeatAt)}</dd>
                            </div>
                            <div class="kv-item">
                              <dt>Finished</dt>
                              <dd>{formatTimestamp(attempt.finishedAt)}</dd>
                            </div>
                            <Show when={attempt.externalRunId}>
                              {(runId) => (
                                <div class="kv-item">
                                  <dt>External run ID</dt>
                                  <dd class="build-inline-copy">
                                    <span class="mono-wrap">{runId()}</span>
                                    <CopyButton text={runId()} label="Copy" appearance="subtle" />
                                  </dd>
                                </div>
                              )}
                            </Show>
                          </dl>
                        </article>
                      )}
                    </For>
                  </div>
                </Show>
              </section>

              <section class="section">
                <h2 class="section-title">Outputs</h2>
                <Show
                  when={data().build.outputs.length > 0}
                  fallback={
                    <EmptyState
                      heading="No build outputs"
                      message="Outputs appear here once the derivation completes and registers store paths."
                    />
                  }
                >
                  <div class="data-table-wrap">
                    <table class="data-table">
                      <thead>
                        <tr>
                          <th>Name</th>
                          <th>Store path</th>
                          <th>NAR hash</th>
                          <th class="col-num">NAR size</th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={data().build.outputs}>
                          {(output) => (
                            <tr>
                              <td class="mono cell-primary col-nowrap">{output.name}</td>
                              <td class="mono-wrap">
                                <span class="build-inline-copy">
                                  <span>{output.outPath}</span>
                                  <CopyButton
                                    text={output.outPath}
                                    label="Copy"
                                    appearance="subtle"
                                  />
                                </span>
                              </td>
                              <td class="mono-wrap">
                                <Show when={output.narHash} fallback={<span class="muted">—</span>}>
                                  {(narHash) => (
                                    <span class="build-inline-copy">
                                      <span>{narHash()}</span>
                                      <CopyButton
                                        text={narHash()}
                                        label="Copy"
                                        appearance="subtle"
                                      />
                                    </span>
                                  )}
                                </Show>
                              </td>
                              <td class="col-num">{formatBytes(output.narSize)}</td>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </table>
                  </div>
                </Show>
              </section>

              <section class="section">
                <h2 class="section-title">
                  Dependencies ({data().build.dependsOnDrvPaths.length})
                </h2>
                <Show
                  when={data().build.dependsOnDrvPaths.length > 0}
                  fallback={
                    <EmptyState
                      heading="No recorded derivation dependencies"
                      message="This build has no upstream derivation paths listed."
                    />
                  }
                >
                  <div class="data-table-wrap">
                    <table class="data-table">
                      <thead>
                        <tr>
                          <th>Derivation path</th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={data().build.dependsOnDrvPaths}>
                          {(drvPath) => (
                            <tr>
                              <td class="mono-wrap">
                                <span class="build-inline-copy">
                                  <span>{drvPath}</span>
                                  <CopyButton text={drvPath} label="Copy" appearance="subtle" />
                                </span>
                              </td>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </table>
                  </div>
                </Show>
              </section>
            </>
          );
        }}
      </Show>
    </div>
  );
}
