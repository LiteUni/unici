import type { UiEvaluationSummary, UiJobsetMatrix } from "@unici/shared";
import type { WinComboBox } from "@winonweb/components/combo-box.js";
import type {
  SegmentedSelectionChangedDetail,
  WinSegmented,
} from "@winonweb/components/segmented.js";
import type {
  SelectorBarSelectionChangedDetail,
  WinSelectorBar,
} from "@winonweb/components/selector-bar.js";
import type { WinTextBox } from "@winonweb/components/text-box.js";
import type { JSX } from "@solidjs/web";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import { encodeJobPath, encodePathSegment, fetchJobsetDetail } from "../../api/client.ts";
import { createQuery } from "../../api/query.ts";
import { A, useParams, useSearchParams } from "../../router/index.tsx";
import { setShellMeta } from "../../theme/preferences.ts";
import {
  bindWinEvents,
  BuildCountsInline,
  EmptyState,
  ErrorBanner,
  formatRelativeTime,
  formatTimestamp,
  getStatusMeta,
  iconGlyphs,
  LoadingState,
  ShieldPreview,
  shortCommit,
  shortId,
  StatusBadge,
  WinIcon,
} from "../../ui/controls.tsx";

type MatrixStatusFilter = "all" | "failing" | "changed" | "uncached";
type JobsetTab = "jobs" | "evals";

const statusFilterOptions: readonly { value: MatrixStatusFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "failing", label: "Failing" },
  { value: "changed", label: "Changed" },
  { value: "uncached", label: "Uncached" },
];

const legendEntries = [
  { label: "Succeeded", tone: "success", glyph: iconGlyphs.checkFilled, cached: false },
  { label: "Cached", tone: "success", glyph: iconGlyphs.cache, cached: true },
  { label: "Failed", tone: "critical", glyph: iconGlyphs.dismissFilled, cached: false },
  { label: "Running", tone: "attention", glyph: iconGlyphs.spinner, cached: false },
  { label: "Blocked / infra", tone: "caution", glyph: iconGlyphs.important, cached: false },
  { label: "Queued", tone: "neutral", glyph: iconGlyphs.clock, cached: false },
] as const;

function parseStatusFilter(raw: string | undefined): MatrixStatusFilter {
  if (raw === "failing" || raw === "changed" || raw === "uncached") {
    return raw;
  }
  return "all";
}

function readParam(value: string | string[] | undefined): string {
  if (Array.isArray(value)) {
    return value[0] ?? "";
  }
  return value ?? "";
}

function JobsetMatrixView(props: {
  projectSlug: string;
  jobsetName: string;
  matrix: UiJobsetMatrix;
  hasFilters: boolean;
  onClearFilters: () => void;
}): JSX.Element {
  return (
    <>
      <Show when={props.matrix.truncated}>
        <win-info-bar
          open
          severity="informational"
          heading="Matrix truncated"
          message={`Showing ${props.matrix.rows.length} of ${props.matrix.totalMatchedRows} matching jobs (${props.matrix.totalUnfilteredRows} total) across the latest ${props.matrix.evalLimit} evaluations (row limit ${props.matrix.rowLimit}). Narrow the filter to view specific jobs.`}
          no-close
        />
      </Show>

      <Show
        when={props.matrix.rows.length > 0 && props.matrix.evaluations.length > 0}
        fallback={
          <EmptyState
            heading={props.hasFilters ? "No jobs match the current filters" : "No matrix data yet"}
            message={
              props.hasFilters
                ? "Clear or relax the job search, system, or status filter."
                : "Builds will appear in the matrix once evaluations complete."
            }
            action={
              props.hasFilters ? (
                <win-button onClick={props.onClearFilters}>Clear filters</win-button>
              ) : undefined
            }
          />
        }
      >
        <div class="matrix-wrap" role="region" aria-label="Job build matrix">
          <table class="matrix-table">
            <thead>
              <tr>
                <th class="matrix-sticky-col">Job / System</th>
                <For each={props.matrix.evaluations} keyed={(evaluation) => evaluation.id}>
                  {(evaluation) => (
                    <th>
                      <A
                        class="mono"
                        href={`/eval/${encodePathSegment(evaluation().id)}`}
                        title={`${shortCommit(evaluation().commitSha)} · ${formatTimestamp(evaluation().startedAt)}`}
                      >
                        #{evaluation().runSeq}
                      </A>
                      <span class="cell-sub mono">
                        {shortCommit(evaluation().commitSha).slice(0, 7)}
                      </span>
                    </th>
                  )}
                </For>
              </tr>
            </thead>
            <tbody>
              <For each={props.matrix.rows} keyed={(row) => `${row.attrPath}\0${row.system}`}>
                {(row) => (
                  <tr>
                    <th class="matrix-sticky-col" scope="row">
                      <A
                        class="mono"
                        href={`/job/${encodePathSegment(props.projectSlug)}/${encodePathSegment(props.jobsetName)}/${encodeJobPath(row().attrPath)}?system=${encodeURIComponent(row().system)}`}
                      >
                        {row().attrPath}
                      </A>
                      <span class="cell-sub mono">{row().system}</span>
                    </th>
                    <For each={props.matrix.evaluations} keyed={(evaluation) => evaluation.id}>
                      {(evaluation) => {
                        const cell = () => row().cellsByEvalId[evaluation().id];
                        return (
                          <td class="matrix-cell">
                            <Show
                              when={cell()}
                              fallback={<span class="matrix-empty-dot" aria-label="Not built" />}
                            >
                              {(entry) => {
                                const meta = () => getStatusMeta(entry().status, entry().isCached);
                                return (
                                  <a
                                    class="matrix-tile"
                                    data-tone={meta().tone}
                                    data-cached={entry().isCached ? "true" : "false"}
                                    href={`/build/${encodePathSegment(entry().buildId)}`}
                                    aria-label={`${row().attrPath} (${row().system}) · eval #${evaluation().runSeq}`}
                                  >
                                    <WinIcon glyph={meta().glyph} />
                                    <win-tooltip placement="top">{meta().label}</win-tooltip>
                                  </a>
                                );
                              }}
                            </Show>
                          </td>
                        );
                      }}
                    </For>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>

        <div class="matrix-legend" aria-label="Matrix status legend">
          <For each={legendEntries}>
            {(item) => (
              <span class="matrix-legend-item">
                <span
                  class="matrix-tile"
                  data-tone={item.tone}
                  data-cached={item.cached ? "true" : "false"}
                  aria-hidden="true"
                >
                  <WinIcon glyph={item.glyph} />
                </span>
                <span>{item.label}</span>
              </span>
            )}
          </For>
        </div>
      </Show>
    </>
  );
}

function JobsetEvaluationsTable(props: {
  projectSlug: string;
  jobsetName: string;
  evaluations: readonly UiEvaluationSummary[];
}): JSX.Element {
  return (
    <Show
      when={props.evaluations.length > 0}
      fallback={
        <EmptyState
          heading="No evaluations yet"
          message="Evaluations for this jobset will appear here once triggered."
        />
      }
    >
      <div class="data-table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Evaluation</th>
              <th>Commit</th>
              <th>Status</th>
              <th>Builds</th>
              <th>Started</th>
            </tr>
          </thead>
          <tbody>
            <For each={props.evaluations}>
              {(entry) => (
                <tr>
                  <td class="col-nowrap">
                    <A
                      class="mono cell-primary"
                      href={`/eval/${encodePathSegment(entry.evaluation.id)}`}
                    >
                      #{entry.evaluation.runSeq}
                    </A>
                    <span class="cell-sub mono">{shortId(entry.evaluation.id)}</span>
                  </td>
                  <td class="mono col-nowrap">{shortCommit(entry.evaluation.commitSha)}</td>
                  <td class="col-nowrap">
                    <StatusBadge status={entry.evaluation.status} />
                  </td>
                  <td>
                    <BuildCountsInline counts={entry.buildCounts} />
                  </td>
                  <td class="col-nowrap muted" title={formatTimestamp(entry.evaluation.startedAt)}>
                    {formatRelativeTime(entry.evaluation.startedAt)}
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
      <div class="pagination-row">
        <span class="muted">Showing the most recent evaluations.</span>
        <win-hyperlink-button
          href={`/jobset/${encodePathSegment(props.projectSlug)}/${encodePathSegment(props.jobsetName)}/evals`}
        >
          Browse all evaluations
        </win-hyperlink-button>
      </div>
    </Show>
  );
}

export function JobsetPage(): JSX.Element {
  const params = useParams();
  const [searchParams, setSearchParams] = useSearchParams();

  const projectSlug = () => params.project ?? "";
  const jobsetName = () => params.jobset ?? "";
  const queryFilter = () => readParam(searchParams.q);
  const systemFilter = () => readParam(searchParams.system);
  const statusFilter = () => parseStatusFilter(readParam(searchParams.status));
  const activeTab = createMemo<JobsetTab>(() =>
    readParam(searchParams.tab) === "evals" ? "evals" : "jobs",
  );

  const [qInput, setQInput] = createSignal(queryFilter());
  const [searchEl, setSearchEl] = createSignal<WinTextBox>();
  const [systemEl, setSystemEl] = createSignal<WinComboBox>();
  const [statusEl, setStatusEl] = createSignal<WinSegmented>();
  const [tabEl, setTabEl] = createSignal<WinSelectorBar>();

  let debounceTimer: number | undefined;
  onCleanup(() => {
    if (debounceTimer !== undefined) {
      window.clearTimeout(debounceTimer);
    }
  });

  createEffect(queryFilter, (external) => {
    setQInput(external);
    const box = searchEl();
    if (box && box.value !== external) {
      box.value = external;
    }
  });

  createEffect(systemFilter, (external) => {
    const combo = systemEl();
    if (combo && combo.value !== external) {
      combo.value = external;
    }
  });

  createEffect(statusFilter, (external) => {
    const seg = statusEl();
    const nextIndex = statusFilterOptions.findIndex((option) => option.value === external);
    if (seg && nextIndex >= 0 && seg.selectedIndex !== nextIndex) {
      seg.selectedIndex = nextIndex;
    }
  });

  createEffect(activeTab, (external) => {
    const bar = tabEl();
    const nextIndex = external === "evals" ? 1 : 0;
    if (bar && bar.selectedIndex !== nextIndex) {
      bar.selectedIndex = nextIndex;
    }
  });

  const query = createQuery({
    key: () => [
      "jobset",
      projectSlug(),
      jobsetName(),
      queryFilter(),
      systemFilter(),
      statusFilter(),
    ],
    enabled: () => projectSlug().length > 0 && jobsetName().length > 0,
    fetcher: (signal) =>
      fetchJobsetDetail(
        projectSlug(),
        jobsetName(),
        {
          q: queryFilter(),
          system: systemFilter(),
          status: statusFilter(),
        },
        signal,
      ),
    autoRefresh: true,
  });

  createEffect(
    () => ({ project: projectSlug(), jobset: jobsetName() }),
    ({ project, jobset }) => {
      setShellMeta({
        title: `${project}/${jobset}`,
        breadcrumbs: [
          { label: "Overview", href: "/" },
          { label: "Projects", href: "/projects" },
          { label: project, href: `/project/${encodePathSegment(project)}` },
          { label: jobset },
        ],
        backHref: `/project/${encodePathSegment(project)}`,
        jsonUrl: `/jobset/${encodePathSegment(project)}/${encodePathSegment(jobset)}?format=json`,
        onRefresh: () => {
          void query.refetch();
        },
      });
    },
  );

  function commitQueryInput(value: string): void {
    if (debounceTimer !== undefined) {
      window.clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    setSearchParams({ q: value.trim() || undefined }, { replace: true });
  }

  function clearFilters(): void {
    if (debounceTimer !== undefined) {
      window.clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    setQInput("");
    const box = searchEl();
    if (box) {
      box.value = "";
    }
    const combo = systemEl();
    if (combo) {
      combo.value = "";
    }
    const seg = statusEl();
    if (seg) {
      seg.selectedIndex = 0;
    }
    setSearchParams({ q: undefined, system: undefined, status: undefined }, { replace: true });
  }

  bindWinEvents(tabEl, (el, signal) => {
    el.addEventListener(
      "selectionchanged",
      (event) => {
        const detail = (event as CustomEvent<SelectorBarSelectionChangedDetail>).detail;
        const val = detail.item?.value;
        if ((val === "jobs" || val === "evals") && val !== activeTab()) {
          setSearchParams({ tab: val }, { replace: true });
        }
      },
      { signal },
    );
  });

  bindWinEvents(searchEl, (el, signal) => {
    el.addEventListener(
      "input",
      (event) => {
        const value = (event.currentTarget as WinTextBox).value;
        setQInput(value);
        if (debounceTimer !== undefined) {
          window.clearTimeout(debounceTimer);
        }
        debounceTimer = window.setTimeout(() => {
          commitQueryInput(value);
        }, 180);
      },
      { signal },
    );
    el.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Enter") {
          commitQueryInput(el.value);
        }
      },
      { signal },
    );
    el.addEventListener(
      "change",
      (event) => {
        commitQueryInput((event.currentTarget as WinTextBox).value);
      },
      { signal },
    );
  });

  bindWinEvents(systemEl, (el, signal) => {
    el.addEventListener(
      "change",
      (event) => {
        const val = (event.currentTarget as WinComboBox).value;
        setSearchParams({ system: val || undefined }, { replace: true });
      },
      { signal },
    );
  });

  bindWinEvents(statusEl, (el, signal) => {
    el.addEventListener(
      "selectionchanged",
      (event) => {
        const detail = (event as CustomEvent<SegmentedSelectionChangedDetail>).detail;
        const val = detail.item?.value;
        if (
          (val === "all" || val === "failing" || val === "changed" || val === "uncached") &&
          val !== statusFilter()
        ) {
          setSearchParams({ status: val === "all" ? undefined : val }, { replace: true });
        }
      },
      { signal },
    );
  });

  const hasFilters = () =>
    queryFilter().length > 0 || systemFilter().length > 0 || statusFilter() !== "all";

  return (
    <Switch>
      <Match when={query.isLoading() && !query.data()}>
        <LoadingState label="Loading jobset…" />
      </Match>
      <Match when={query.error() && !query.data()}>
        <ErrorBanner
          heading="Could not load jobset"
          error={query.error()}
          onRetry={() => {
            void query.refetch();
          }}
        />
      </Match>
      <Match when={query.data()}>
        {(data) => {
          const jobsetPath = `/jobset/${encodePathSegment(data().project.slug)}/${encodePathSegment(data().jobset.name)}`;
          return (
            <>
              <Show when={query.error()}>
                <ErrorBanner
                  heading="Refresh failed"
                  error={query.error()}
                  onRetry={() => {
                    void query.refetch();
                  }}
                />
              </Show>

              <div class="meta-strip">
                <div class="meta-pair">
                  <span class="meta-label">Evaluations</span>
                  <span class="meta-value num">{data().counts.evalCount}</span>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Scheduled</span>
                  <span class="meta-value num">{data().counts.scheduledCount}</span>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Succeeded</span>
                  <span class="meta-value num">{data().counts.succeededCount}</span>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Failed</span>
                  <span class="meta-value num">{data().counts.failedCount}</span>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Last checked</span>
                  <span class="meta-value" title={formatTimestamp(data().counts.lastCheckedAtMs)}>
                    {formatRelativeTime(data().counts.lastCheckedAtMs)}
                  </span>
                </div>
                <ShieldPreview
                  shieldPath={`${jobsetPath}/shield`}
                  linkPath={jobsetPath}
                  label={`${data().project.slug}/${data().jobset.name}`}
                />
              </div>

              <win-selector-bar
                ref={setTabEl}
                aria-label="Jobset view"
                selected-index={activeTab() === "evals" ? 1 : 0}
              >
                <win-selector-bar-item
                  value="jobs"
                  icon={iconGlyphs.grid}
                  selected={activeTab() === "jobs"}
                >
                  Jobs Matrix
                </win-selector-bar-item>
                <win-selector-bar-item
                  value="evals"
                  icon={iconGlyphs.list}
                  selected={activeTab() === "evals"}
                >
                  Evaluations
                </win-selector-bar-item>
              </win-selector-bar>

              <Show
                when={activeTab() === "jobs"}
                fallback={
                  <JobsetEvaluationsTable
                    projectSlug={data().project.slug}
                    jobsetName={data().jobset.name}
                    evaluations={data().recentEvaluations}
                  />
                }
              >
                <div class="filter-bar">
                  <win-text-box
                    ref={setSearchEl}
                    class="filter-field"
                    type="search"
                    header="Job filter"
                    placeholder="Filter by attribute path"
                    value={qInput()}
                  />

                  <win-combo-box
                    ref={setSystemEl}
                    class="filter-field-compact"
                    header="System"
                    placeholder="All systems"
                    value={systemFilter()}
                  >
                    <win-combo-box-item value="" selected={systemFilter() === ""}>
                      All systems
                    </win-combo-box-item>
                    <For each={data().matrix.availableSystems}>
                      {(sys) => (
                        <win-combo-box-item value={sys} selected={systemFilter() === sys}>
                          {sys}
                        </win-combo-box-item>
                      )}
                    </For>
                  </win-combo-box>

                  <div class="filter-actions">
                    <win-segmented
                      ref={setStatusEl}
                      aria-label="Status filter"
                      selected-index={statusFilterOptions.findIndex(
                        (option) => option.value === statusFilter(),
                      )}
                    >
                      <For each={statusFilterOptions}>
                        {(option) => (
                          <win-segmented-item
                            value={option.value}
                            selected={statusFilter() === option.value}
                          >
                            {option.label}
                          </win-segmented-item>
                        )}
                      </For>
                    </win-segmented>

                    <Show when={hasFilters()}>
                      <win-button onClick={clearFilters}>Clear</win-button>
                    </Show>
                  </div>
                </div>

                <JobsetMatrixView
                  projectSlug={data().project.slug}
                  jobsetName={data().jobset.name}
                  matrix={data().matrix}
                  hasFilters={hasFilters()}
                  onClearFilters={clearFilters}
                />
              </Show>
            </>
          );
        }}
      </Match>
    </Switch>
  );
}
