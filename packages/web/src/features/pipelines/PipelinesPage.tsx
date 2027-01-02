import type { UiEvaluationDetailResponse, UiPipelineItem } from "@unici/shared";
import type { JSX } from "@solidjs/web";
import type { WinComboBox } from "@winonweb/components/combo-box.js";
import type { WinExpander } from "@winonweb/components/expander.js";
import type { WinTextBox } from "@winonweb/components/text-box.js";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { fetchEvaluationDetail, fetchPipelines } from "../../api/client.ts";
import { createQuery } from "../../api/query.ts";
import { A, useSearchParams } from "../../router/index.tsx";
import { setShellMeta } from "../../theme/preferences.ts";
import {
  bindWinEvents,
  BuildCountsInline,
  CopyButton,
  EmptyState,
  ErrorBanner,
  formatDuration,
  formatForgeLabel,
  formatRelativeTime,
  formatTimestamp,
  getStatusMeta,
  iconGlyphs,
  LoadingState,
  shortCommit,
  shortId,
  StatusBadge,
  WinIcon,
} from "../../ui/controls.tsx";
import {
  buildPipelineSearchParams,
  hasActivePipelineFilter,
  parsePipelineFilter,
  pipelineStatusOptions,
  type PipelineFilter,
  type PipelineStatusFilter,
} from "./helpers.ts";
import "./pipelines.css";

const pageSize = 25;

function PipelineDetailsExpander(props: { item: UiPipelineItem }): JSX.Element {
  const [expanderEl, setExpanderEl] = createSignal<WinExpander>();
  const [expanded, setExpanded] = createSignal(false);
  const [detail, setDetail] = createSignal<UiEvaluationDetailResponse | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  let controller: AbortController | null = null;

  async function loadDetails(): Promise<void> {
    if (loading()) {
      return;
    }
    controller?.abort();
    const nextController = new AbortController();
    controller = nextController;
    setLoading(true);
    setError(null);
    try {
      const response = await fetchEvaluationDetail(props.item.evaluation.id, nextController.signal);
      if (controller !== nextController) {
        return;
      }
      setDetail(response);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      if (controller === nextController) {
        setError(err instanceof Error ? err.message : "Failed to load pipeline builds.");
      }
    } finally {
      if (controller === nextController) {
        setLoading(false);
      }
    }
  }

  bindWinEvents(expanderEl, (el, signal) => {
    el.addEventListener(
      "expanding",
      () => {
        setExpanded(true);
        if (!detail()) {
          void loadDetails();
        }
      },
      { signal },
    );
    el.addEventListener(
      "collapsed",
      () => {
        controller?.abort();
        controller = null;
        setLoading(false);
        setError(null);
        setDetail(null);
        setExpanded(false);
      },
      { signal },
    );
    signal.addEventListener("abort", () => {
      controller?.abort();
      controller = null;
    });
  });

  return (
    <win-expander
      ref={setExpanderEl}
      class="pipeline-expander"
      header={
        props.item.workflowCount > 0
          ? `Workflows & builds (${props.item.workflowCount} ${props.item.workflowCount === 1 ? "workflow" : "workflows"})`
          : `Builds (${props.item.buildCounts.total})`
      }
      horizontal-content-alignment="stretch"
      expanded={expanded()}
    >
      <Show when={expanded()}>
        <div class="pipeline-step-list">
          <Show when={loading()}>
            <LoadingState label="Loading workflows and builds…" />
          </Show>

          <Show when={error()}>
            {(message) => (
              <win-info-bar
                open
                severity="error"
                heading="Could not load pipeline details"
                message={message()}
                no-close
              >
                <win-button
                  slot="action"
                  onClick={() => {
                    void loadDetails();
                  }}
                >
                  Try again
                </win-button>
              </win-info-bar>
            )}
          </Show>

          <Show when={detail()}>
            {(loaded) => (
              <>
                <Show when={loaded().workflows.length > 0}>
                  <For each={loaded().workflows}>
                    {(workflow) => (
                      <div class="pipeline-step-group">
                        <div class="pipeline-step-group-header">
                          <span class="mono">{workflow.id}</span>
                          <StatusBadge status={workflow.status} />
                        </div>
                        <div class="pipeline-step-chips">
                          <For each={workflow.steps}>
                            {(step) => {
                              const meta = () => getStatusMeta(step.status, step.isCached);
                              return (
                                <A
                                  href={`/build/${encodeURIComponent(step.buildId)}`}
                                  class="pipeline-step-chip"
                                  data-tone={meta().tone}
                                >
                                  <WinIcon glyph={meta().glyph} />
                                  <span class="mono">#{step.step}</span>
                                  <span>{step.attrPath}</span>
                                </A>
                              );
                            }}
                          </For>
                        </div>
                      </div>
                    )}
                  </For>
                </Show>

                <Show when={loaded().workflows.length === 0 && loaded().builds.length > 0}>
                  <div class="pipeline-step-chips">
                    <For each={loaded().builds.slice(0, 18)}>
                      {(build) => {
                        const meta = () => getStatusMeta(build.status, build.isCached);
                        return (
                          <A
                            href={`/build/${encodeURIComponent(build.id)}`}
                            class="pipeline-step-chip"
                            data-tone={meta().tone}
                          >
                            <WinIcon glyph={meta().glyph} />
                            <span>{build.attrPath}</span>
                            <span class="muted mono">{build.system}</span>
                          </A>
                        );
                      }}
                    </For>
                  </div>
                  <Show when={loaded().builds.length > 18}>
                    <span class="muted">
                      Showing 18 of {loaded().builds.length} builds. Open the evaluation to view
                      all.
                    </span>
                  </Show>
                </Show>

                <Show when={loaded().workflows.length === 0 && loaded().builds.length === 0}>
                  <span class="muted">No builds were scheduled for this evaluation.</span>
                </Show>
              </>
            )}
          </Show>
        </div>
      </Show>
    </win-expander>
  );
}

export function PipelinesPage(): JSX.Element {
  const [searchParams, setSearchParams] = useSearchParams();
  const [searchEl, setSearchEl] = createSignal<WinTextBox>();
  const [statusEl, setStatusEl] = createSignal<WinComboBox>();

  const [cursorStack, setCursorStack] = createSignal<(string | null)[]>([null]);

  const filter = createMemo(() => parsePipelineFilter(searchParams as Record<string, unknown>));
  const currentCursor = createMemo(() => cursorStack()[cursorStack().length - 1] ?? null);

  createEffect(
    () => ({ q: filter().q, status: filter().status }),
    () => {
      setCursorStack([null]);
    },
  );

  function updateFilter(patch: Partial<PipelineFilter>): void {
    const next: PipelineFilter = { ...filter(), ...patch };
    setCursorStack([null]);
    setSearchParams(buildPipelineSearchParams(next), { replace: true });
  }

  function clearFilters(): void {
    setCursorStack([null]);
    setSearchParams(buildPipelineSearchParams({ q: "", status: "all" }), { replace: true });
  }

  const pipelinesQuery = createQuery({
    key: () => ["pipelines", filter().q, filter().status, currentCursor()],
    fetcher: (signal) =>
      fetchPipelines(
        {
          q: filter().q.trim() || undefined,
          status: filter().status,
          limit: pageSize,
          cursor: currentCursor(),
        },
        signal,
      ),
    autoRefresh: () => currentCursor() === null,
  });

  createEffect(
    () => pipelinesQuery.refetch,
    () => {
      setShellMeta({
        title: "Pipelines",
        breadcrumbs: [{ label: "Pipelines" }],
        jsonUrl: null,
        backHref: "/",
        onRefresh: () => {
          void pipelinesQuery.refetch();
        },
      });
    },
  );

  bindWinEvents(searchEl, (el, signal) => {
    el.addEventListener(
      "input",
      (event) => {
        updateFilter({ q: (event.currentTarget as WinTextBox).value ?? "" });
      },
      { signal },
    );
  });

  bindWinEvents(statusEl, (el, signal) => {
    el.addEventListener(
      "change",
      (event) => {
        const raw = (event.currentTarget as WinComboBox).value ?? "all";
        updateFilter({ status: raw as PipelineStatusFilter });
      },
      { signal },
    );
  });

  createEffect(
    () => filter().q,
    (value) => {
      const el = searchEl();
      if (el && el.value !== value) {
        el.value = value;
      }
    },
  );

  createEffect(
    () => filter().status,
    (value) => {
      const el = statusEl();
      if (el && el.value !== value) {
        el.value = value;
      }
    },
  );

  function goToNextPage(): void {
    const nextCursor = pipelinesQuery.data()?.nextCursor;
    if (!nextCursor) {
      return;
    }
    setCursorStack((prev) => [...prev, nextCursor]);
  }

  function goToPreviousPage(): void {
    setCursorStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
  }

  function goToFirstPage(): void {
    setCursorStack([null]);
  }

  return (
    <div class="pipelines-page">
      <div class="filter-bar">
        <win-text-box
          ref={setSearchEl}
          class="filter-field"
          type="search"
          header="Search pipelines"
          placeholder="Project, jobset, ref, or commit"
          value={filter().q}
        />

        <win-combo-box
          ref={setStatusEl}
          class="filter-field-compact"
          header="Status"
          value={filter().status}
        >
          <For each={pipelineStatusOptions}>
            {(option) => (
              <win-combo-box-item value={option.value} selected={filter().status === option.value}>
                {option.label}
              </win-combo-box-item>
            )}
          </For>
        </win-combo-box>

        <Show when={hasActivePipelineFilter(filter())}>
          <div class="filter-actions">
            <win-button onClick={clearFilters}>Clear filters</win-button>
          </div>
        </Show>
      </div>

      <Show when={pipelinesQuery.isLoading()}>
        <LoadingState label="Loading pipelines…" />
      </Show>

      <Show when={pipelinesQuery.error()}>
        {(err) => (
          <ErrorBanner
            heading="Could not load pipelines"
            error={err()}
            onRetry={() => {
              void pipelinesQuery.refetch();
            }}
          />
        )}
      </Show>

      <Show when={pipelinesQuery.data()}>
        {(data) => (
          <>
            <Show
              when={data().pipelines.length > 0}
              fallback={
                <EmptyState
                  heading={
                    hasActivePipelineFilter(filter())
                      ? "No matching pipelines"
                      : "No pipelines recorded yet"
                  }
                  message={
                    hasActivePipelineFilter(filter())
                      ? "Adjust or clear the search query or status filter to view more runs."
                      : "Spindle and CI evaluation runs will appear here once projects submit evaluations."
                  }
                  action={
                    hasActivePipelineFilter(filter()) ? (
                      <win-button onClick={clearFilters}>Clear filters</win-button>
                    ) : undefined
                  }
                />
              }
            >
              <div class="pipelines-list">
                <For each={data().pipelines} keyed={(item) => item.evaluation.id}>
                  {(item) => (
                    <article class="pipeline-card">
                      <div class="pipeline-card-top">
                        <div class="pipeline-card-identity">
                          <StatusBadge status={item().evaluation.status} />
                          <A
                            href={`/eval/${encodeURIComponent(item().evaluation.id)}`}
                            class="pipeline-title-link"
                          >
                            {item().projectSlug} / {item().jobsetName}
                          </A>
                          <span class="mono muted">#{item().evaluation.runSeq}</span>
                          <Show when={item().evaluation.trustTier === "ephemeral_sandboxed"}>
                            <span class="pipeline-trust-chip">
                              <WinIcon glyph={iconGlyphs.lock} />
                              Sandboxed
                            </span>
                          </Show>
                        </div>

                        <div class="inline-actions">
                          <win-hyperlink-button
                            href={`/jobset/${encodeURIComponent(item().projectSlug)}/${encodeURIComponent(item().jobsetName)}`}
                          >
                            Jobset
                          </win-hyperlink-button>
                          <win-hyperlink-button
                            href={`/eval/${encodeURIComponent(item().evaluation.id)}`}
                          >
                            Evaluation
                          </win-hyperlink-button>
                        </div>
                      </div>

                      <div class="pipeline-card-meta">
                        <span>{formatForgeLabel(item().forge)}</span>
                        <span class="inline-actions">
                          <span class="mono">{shortCommit(item().evaluation.commitSha)}</span>
                          <CopyButton
                            text={item().evaluation.commitSha}
                            label="Copy"
                            appearance="subtle"
                          />
                        </span>
                        <Show when={item().evaluation.gitRef}>
                          {(gitRef) => <span class="mono">{gitRef()}</span>}
                        </Show>
                        <span title={formatTimestamp(item().evaluation.startedAt)}>
                          {formatRelativeTime(item().evaluation.startedAt)}
                        </span>
                        <span>
                          {formatDuration(
                            item().evaluation.startedAt,
                            item().evaluation.finishedAt,
                          )}
                        </span>
                        <span class="pipeline-workflow-chip">
                          <WinIcon glyph={iconGlyphs.tree} />
                          {item().workflowCount}{" "}
                          {item().workflowCount === 1 ? "workflow" : "workflows"}
                        </span>
                        <span class="mono muted">eval {shortId(item().evaluation.id)}</span>
                      </div>

                      <div>
                        <BuildCountsInline counts={item().buildCounts} />
                      </div>

                      <Show when={item().evaluation.evalError}>
                        {(evalErr) => (
                          <win-info-bar
                            open
                            severity="error"
                            heading="Evaluation error"
                            message={evalErr()}
                            no-close
                          />
                        )}
                      </Show>

                      <PipelineDetailsExpander item={item()} />
                    </article>
                  )}
                </For>
              </div>
            </Show>

            <div class="pagination-row">
              <span class="muted">Page {cursorStack().length}</span>
              <div class="inline-actions">
                <Show when={cursorStack().length > 1}>
                  <win-button onClick={goToFirstPage}>First page</win-button>
                  <win-button onClick={goToPreviousPage}>Previous</win-button>
                </Show>
                <win-button disabled={data().nextCursor === null} onClick={goToNextPage}>
                  Next
                </win-button>
              </div>
            </div>
          </>
        )}
      </Show>
    </div>
  );
}
