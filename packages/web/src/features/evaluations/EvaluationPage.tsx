import type { Build, UiWorkflowGroup } from "@unici/shared";
import type { JSX } from "@solidjs/web";
import type { WinComboBox } from "@winonweb/components/combo-box.js";
import type { WinExpander } from "@winonweb/components/expander.js";
import type { WinSelectorBar } from "@winonweb/components/selector-bar.js";
import type { WinTextBox } from "@winonweb/components/text-box.js";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { encodeJobPath, fetchEvaluationDetail, hydraJsonUrl } from "../../api/client.ts";
import { createQuery } from "../../api/query.ts";
import { A, useLocation, useNavigate, useParams, useSearchParams } from "../../router/index.tsx";
import { setShellMeta } from "../../theme/preferences.ts";
import {
  bindWinEvents,
  BuildCountsInline,
  CopyButton,
  EmptyState,
  ErrorBanner,
  formatDuration,
  formatTimestamp,
  formatTrustTier,
  getStatusMeta,
  iconGlyphs,
  LoadingState,
  shortCommit,
  shortId,
  StatusBadge,
  WinIcon,
} from "../../ui/controls.tsx";
import {
  buildEvalSearchParams,
  collectEvalSystems,
  computeSystemBreakdowns,
  countRawDiffEntries,
  createEvalDiffSections,
  evalStatusFilterOptions,
  filterEvalDiffSections,
  formatFlakeLockDiffRows,
  matchesEvalBuildFilter,
  parseEvalSearchState,
  resolveForgeLinks,
  type EvalBuildFilter,
  type EvalDiffSection,
  type EvalSectionKey,
  type EvalStatusFilter,
} from "./helpers.ts";
import "./evaluations.css";

function openExternalSafe(url: string | null): void {
  if (!url) {
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

type BuildSortKey = "attrPath" | "status" | "system" | "duration" | "updatedAt";

const sectionOrder: readonly EvalSectionKey[] = [
  "changes",
  "builds",
  "workflows",
  "flake",
  "bindings",
];

function EvalFilterToolbar(props: {
  filter: EvalBuildFilter;
  systems: readonly string[];
  onFilterChange: (patch: Partial<EvalBuildFilter>) => void;
  onClear: () => void;
}): JSX.Element {
  const [searchEl, setSearchEl] = createSignal<WinTextBox>();
  const [systemEl, setSystemEl] = createSignal<WinComboBox>();
  const [statusEl, setStatusEl] = createSignal<WinComboBox>();

  const hasFilters = createMemo(
    () =>
      props.filter.q.trim().length > 0 ||
      props.filter.system.length > 0 ||
      props.filter.status !== "all",
  );

  bindWinEvents(searchEl, (el, signal) => {
    el.addEventListener(
      "input",
      (event) => {
        const value = (event.currentTarget as WinTextBox).value ?? "";
        props.onFilterChange({ q: value });
      },
      { signal },
    );
  });

  bindWinEvents(systemEl, (el, signal) => {
    el.addEventListener(
      "change",
      (event) => {
        const value = (event.currentTarget as WinComboBox).value ?? "";
        props.onFilterChange({ system: value });
      },
      { signal },
    );
  });

  bindWinEvents(statusEl, (el, signal) => {
    el.addEventListener(
      "change",
      (event) => {
        const value = (event.currentTarget as WinComboBox).value ?? "all";
        props.onFilterChange({ status: value as EvalStatusFilter });
      },
      { signal },
    );
  });

  createEffect(
    () => props.filter.q,
    (value) => {
      const el = searchEl();
      if (el && el.value !== value) {
        el.value = value;
      }
    },
  );

  createEffect(
    () => props.filter.system,
    (value) => {
      const el = systemEl();
      if (el && el.value !== value) {
        el.value = value;
      }
    },
  );

  createEffect(
    () => props.filter.status,
    (value) => {
      const el = statusEl();
      if (el && el.value !== value) {
        el.value = value;
      }
    },
  );

  return (
    <div class="filter-bar">
      <win-text-box
        ref={setSearchEl}
        class="filter-field"
        type="search"
        header="Search builds"
        placeholder="Attribute path or package name"
        value={props.filter.q}
      />

      <win-combo-box
        ref={setSystemEl}
        class="filter-field-compact"
        header="System"
        placeholder="All systems"
        value={props.filter.system}
      >
        <win-combo-box-item value="" selected={props.filter.system === ""}>
          All systems
        </win-combo-box-item>
        <For each={props.systems}>
          {(system) => (
            <win-combo-box-item value={system} selected={props.filter.system === system}>
              {system}
            </win-combo-box-item>
          )}
        </For>
      </win-combo-box>

      <win-combo-box
        ref={setStatusEl}
        class="filter-field-compact"
        header="Status"
        value={props.filter.status}
      >
        <For each={evalStatusFilterOptions}>
          {(option) => (
            <win-combo-box-item
              value={option.value}
              selected={props.filter.status === option.value}
            >
              {option.label}
            </win-combo-box-item>
          )}
        </For>
      </win-combo-box>

      <Show when={hasFilters()}>
        <div class="filter-actions">
          <win-button onClick={props.onClear}>Clear filters</win-button>
        </div>
      </Show>
    </div>
  );
}

function DiffSectionExpander(props: {
  section: EvalDiffSection;
  projectSlug: string;
  jobsetName: string;
}): JSX.Element {
  const [expanderEl, setExpanderEl] = createSignal<WinExpander>();
  const [expanded, setExpanded] = createSignal(props.section.defaultExpanded);

  bindWinEvents(expanderEl, (el, signal) => {
    el.addEventListener(
      "expanding",
      () => {
        setExpanded(true);
      },
      { signal },
    );
    el.addEventListener(
      "collapsed",
      () => {
        setExpanded(false);
      },
      { signal },
    );
  });

  return (
    <win-expander
      ref={setExpanderEl}
      class="eval-expander"
      horizontal-content-alignment="stretch"
      expanded={expanded()}
    >
      <div slot="header" class="eval-expander-header">
        <span class="eval-expander-title">
          <span>{props.section.label}</span>
          <span class="eval-diff-count" data-tone={props.section.tone}>
            {props.section.rows.length}
          </span>
        </span>
      </div>

      <Show when={expanded()}>
        <div class="data-table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Attribute</th>
                <th>System</th>
                <th>Status</th>
                <Show when={props.section.key !== "added" && props.section.key !== "removed"}>
                  <th>Previous</th>
                </Show>
                <th class="col-num">Duration</th>
              </tr>
            </thead>
            <tbody>
              <For each={props.section.rows}>
                {(row) => (
                  <tr>
                    <td>
                      <A href={`/build/${encodeURIComponent(row.build.id)}`} class="cell-primary">
                        {row.build.attrPath}
                      </A>
                      <span class="cell-sub mono">{row.build.nixName}</span>
                    </td>
                    <td class="col-nowrap mono">
                      <A
                        href={`/job/${encodeURIComponent(props.projectSlug)}/${encodeURIComponent(props.jobsetName)}/${encodeJobPath(row.build.attrPath)}?system=${encodeURIComponent(row.build.system)}`}
                      >
                        {row.build.system}
                      </A>
                    </td>
                    <td class="col-nowrap">
                      <StatusBadge status={row.build.status} isCached={row.build.isCached} />
                    </td>
                    <Show when={props.section.key !== "added" && props.section.key !== "removed"}>
                      <td class="col-nowrap">
                        <Show when={row.previousStatus} fallback={<span class="muted">—</span>}>
                          {(prev) => <StatusBadge status={prev()} />}
                        </Show>
                      </td>
                    </Show>
                    <td class="col-num">
                      {formatDuration(row.build.createdAt, row.build.finishedAt)}
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </Show>
    </win-expander>
  );
}

function AllBuildsTable(props: {
  builds: Build[];
  projectSlug: string;
  jobsetName: string;
}): JSX.Element {
  const [sortKey, setSortKey] = createSignal<BuildSortKey>("attrPath");
  const [sortAsc, setSortAsc] = createSignal(true);

  const toggleSort = (key: BuildSortKey): void => {
    if (sortKey() === key) {
      setSortAsc((prev) => !prev);
      return;
    }
    setSortKey(key);
    setSortAsc(key === "attrPath" || key === "system" || key === "status");
  };

  const sortedBuilds = createMemo(() => {
    const key = sortKey();
    const dir = sortAsc() ? 1 : -1;
    const now = Date.now();
    return [...props.builds].toSorted((a, b) => {
      switch (key) {
        case "attrPath":
          return a.attrPath.localeCompare(b.attrPath) * dir;
        case "system":
          return a.system.localeCompare(b.system) * dir;
        case "status":
          return (
            getStatusMeta(a.status, a.isCached).label.localeCompare(
              getStatusMeta(b.status, b.isCached).label,
            ) * dir
          );
        case "duration":
          return (
            ((a.finishedAt ?? now) - a.createdAt - ((b.finishedAt ?? now) - b.createdAt)) * dir
          );
        case "updatedAt":
          return (a.updatedAt - b.updatedAt) * dir;
      }
    });
  });

  const ariaSort = (key: BuildSortKey): "ascending" | "descending" | "none" =>
    sortKey() === key ? (sortAsc() ? "ascending" : "descending") : "none";

  const SortHeader = (headerProps: { label: string; sortKey: BuildSortKey; class?: string }) => (
    <th class={headerProps.class} aria-sort={ariaSort(headerProps.sortKey)}>
      <button
        type="button"
        class="eval-sort-btn"
        onClick={() => {
          toggleSort(headerProps.sortKey);
        }}
      >
        <span>{headerProps.label}</span>
        <Show when={sortKey() === headerProps.sortKey}>
          <WinIcon
            class="eval-sort-glyph"
            glyph={sortAsc() ? iconGlyphs.chevronUp : iconGlyphs.chevronDown}
          />
        </Show>
      </button>
    </th>
  );

  return (
    <Show
      when={sortedBuilds().length > 0}
      fallback={
        <EmptyState
          heading="No matching builds"
          message="Adjust or clear your attribute path, system, or status filters."
        />
      }
    >
      <div class="data-table-wrap">
        <table class="data-table" aria-label="All evaluation builds">
          <thead>
            <tr>
              <SortHeader label="Attribute" sortKey="attrPath" />
              <SortHeader label="Status" sortKey="status" />
              <SortHeader label="System" sortKey="system" />
              <SortHeader label="Duration" sortKey="duration" class="col-num" />
              <SortHeader label="Updated" sortKey="updatedAt" />
            </tr>
          </thead>
          <tbody>
            <For each={sortedBuilds()}>
              {(build) => (
                <tr>
                  <td>
                    <A href={`/build/${encodeURIComponent(build.id)}`} class="cell-primary">
                      {build.attrPath}
                    </A>
                    <span class="cell-sub mono">
                      {build.nixName || `${props.projectSlug}/${props.jobsetName}`}
                    </span>
                  </td>
                  <td class="col-nowrap">
                    <StatusBadge status={build.status} isCached={build.isCached} />
                  </td>
                  <td class="col-nowrap mono">
                    <A
                      href={`/job/${encodeURIComponent(props.projectSlug)}/${encodeURIComponent(props.jobsetName)}/${encodeJobPath(build.attrPath)}?system=${encodeURIComponent(build.system)}`}
                    >
                      {build.system}
                    </A>
                  </td>
                  <td class="col-num">{formatDuration(build.createdAt, build.finishedAt)}</td>
                  <td class="col-nowrap">{formatTimestamp(build.updatedAt)}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
    </Show>
  );
}

function WorkflowsTree(props: { workflows: readonly UiWorkflowGroup[] }): JSX.Element {
  return (
    <Show
      when={props.workflows.length > 0}
      fallback={
        <EmptyState
          heading="No Spindle workflows"
          message="This evaluation did not record any Spindle workflow groups."
        />
      }
    >
      <div class="eval-workflow-tree">
        <win-tree-view aria-label="Spindle workflows" selection-mode="none">
          <For each={props.workflows}>
            {(workflow) => (
              <win-tree-view-item expanded={!workflow.collapsed} value={workflow.id}>
                <div class="eval-tree-row">
                  <span class="mono cell-primary">{workflow.id}</span>
                  <StatusBadge status={workflow.status} />
                  <span class="eval-tree-meta">
                    {workflow.steps.length} {workflow.steps.length === 1 ? "step" : "steps"}
                  </span>
                  <Show when={workflow.startedAt}>
                    <span class="eval-tree-meta">
                      {formatTimestamp(workflow.startedAt)}
                      <Show when={workflow.finishedAt}>
                        {` (${formatDuration(workflow.startedAt, workflow.finishedAt)})`}
                      </Show>
                    </span>
                  </Show>
                  <Show when={workflow.error}>
                    {(message) => (
                      <div class="eval-tree-error">
                        <win-info-bar
                          open
                          severity="error"
                          heading="Workflow error"
                          message={message()}
                          no-close
                        />
                      </div>
                    )}
                  </Show>
                </div>

                <For each={workflow.steps}>
                  {(step) => (
                    <win-tree-view-item value={step.buildId}>
                      <div class="eval-tree-row">
                        <span class="eval-tree-meta mono">#{step.step}</span>
                        <A href={`/build/${encodeURIComponent(step.buildId)}`} class="cell-primary">
                          {step.attrPath}
                        </A>
                        <StatusBadge status={step.status} isCached={step.isCached} />
                        <span class="eval-tree-meta mono">{step.system}</span>
                        <span class="eval-tree-meta">
                          {step.attempts.length}{" "}
                          {step.attempts.length === 1 ? "attempt" : "attempts"}
                        </span>
                        <Show when={step.finishedAt !== null}>
                          <span class="eval-tree-meta">
                            {formatDuration(step.createdAt, step.finishedAt)}
                          </span>
                        </Show>
                        <Show when={step.error}>
                          {(stepError) => (
                            <span class="eval-tree-meta eval-error-inline">{stepError()}</span>
                          )}
                        </Show>
                      </div>
                    </win-tree-view-item>
                  )}
                </For>
              </win-tree-view-item>
            )}
          </For>
        </win-tree-view>
      </div>
    </Show>
  );
}

export function EvaluationDetailPage(): JSX.Element {
  const params = useParams<{ id: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [selectorEl, setSelectorEl] = createSignal<WinSelectorBar>();
  const [isActiveEval, setIsActiveEval] = createSignal(false);

  const evalId = createMemo(() => params.id ?? "");

  const searchState = createMemo(() =>
    parseEvalSearchState(searchParams as Record<string, unknown>),
  );
  const filter = createMemo(() => searchState().filter);
  const activeTab = createMemo(() => searchState().tab);

  function updateSearchState(nextFilter: EvalBuildFilter, nextTab: EvalSectionKey): void {
    setSearchParams(buildEvalSearchParams(nextFilter, nextTab), { replace: true });
  }

  function handleFilterChange(patch: Partial<EvalBuildFilter>): void {
    updateSearchState({ ...filter(), ...patch }, activeTab());
  }

  function handleClearFilters(): void {
    updateSearchState({ q: "", system: "", status: "all" }, activeTab());
  }

  const evalQuery = createQuery({
    key: () => ["eval", evalId()],
    enabled: () => evalId().length > 0,
    fetcher: (signal) => fetchEvaluationDetail(evalId(), signal),
    autoRefresh: isActiveEval,
  });

  createEffect(
    () => evalQuery.data()?.evaluation.status,
    (status) => {
      setIsActiveEval(status === "pending" || status === "running");
    },
  );

  createEffect(
    () => ({
      data: evalQuery.data(),
      id: evalId(),
      pathname: location.pathname,
      search: location.search,
    }),
    ({ data, id, pathname, search }) => {
      const jsonUrl = hydraJsonUrl(pathname, search);
      if (!data) {
        setShellMeta({
          title: id ? `Eval ${shortId(id)}` : "Evaluation",
          breadcrumbs: [
            { label: "Projects", href: "/projects" },
            { label: id ? `Eval ${shortId(id)}` : "Evaluation" },
          ],
          jsonUrl,
          backHref: "/projects",
          onRefresh: () => {
            void evalQuery.refetch();
          },
        });
        return;
      }
      const jobsetHref = `/jobset/${encodeURIComponent(data.project.slug)}/${encodeURIComponent(data.jobset.name)}`;
      setShellMeta({
        title: `Eval ${shortId(data.evaluation.id)}`,
        breadcrumbs: [
          { label: "Projects", href: "/projects" },
          { label: data.project.slug, href: `/project/${encodeURIComponent(data.project.slug)}` },
          { label: data.jobset.name, href: jobsetHref },
          { label: `Eval ${shortId(data.evaluation.id)}` },
        ],
        jsonUrl,
        backHref: jobsetHref,
        onRefresh: () => {
          void evalQuery.refetch();
        },
      });
    },
  );

  bindWinEvents(selectorEl, (el, signal) => {
    el.addEventListener(
      "selectionchanged",
      (event) => {
        const detail = (event as CustomEvent<{ item?: { value?: string } }>).detail;
        const nextValue = detail.item?.value as EvalSectionKey | undefined;
        if (nextValue && sectionOrder.includes(nextValue) && nextValue !== activeTab()) {
          updateSearchState(filter(), nextValue);
        }
      },
      { signal },
    );
  });

  const systems = createMemo(() => {
    const data = evalQuery.data();
    if (!data) {
      return [];
    }
    return collectEvalSystems(data.builds, data.diff.removed);
  });

  const systemBreakdowns = createMemo(() => {
    const data = evalQuery.data();
    return data ? computeSystemBreakdowns(data.builds) : [];
  });

  const forgeLinks = createMemo(() => {
    const data = evalQuery.data();
    if (!data) {
      return { commitUrl: null, pullUrl: null, bindingGroups: [] };
    }
    return resolveForgeLinks(data.project, data.evaluation, data.bindings);
  });

  const diffBaseSections = createMemo(() => {
    const data = evalQuery.data();
    return data ? createEvalDiffSections(data.diff) : [];
  });

  const diffSections = createMemo(() => filterEvalDiffSections(diffBaseSections(), filter()));

  const totalRawChanges = createMemo(() => {
    const data = evalQuery.data();
    return data ? countRawDiffEntries(data.diff) : 0;
  });

  const filteredBuilds = createMemo(() => {
    const data = evalQuery.data();
    if (!data) {
      return [];
    }
    return data.builds.filter((build) => matchesEvalBuildFilter(build, filter()));
  });

  const flakeRows = createMemo(() =>
    formatFlakeLockDiffRows(evalQuery.data()?.flakeLockDiff ?? null),
  );

  const selectedTabIndex = createMemo(() => sectionOrder.indexOf(activeTab()));
  const jsonHref = createMemo(() => hydraJsonUrl(location.pathname, location.search));

  return (
    <div class="eval-page">
      <Show when={evalQuery.isLoading()}>
        <LoadingState label="Loading evaluation…" />
      </Show>

      <Show when={evalQuery.error()}>
        {(err) => (
          <ErrorBanner
            heading="Could not load evaluation"
            error={err()}
            onRetry={() => {
              void evalQuery.refetch();
            }}
          />
        )}
      </Show>

      <Show when={evalQuery.data()}>
        {(data) => {
          const prevHref = () =>
            data().previousEvaluationId
              ? `/eval/${encodeURIComponent(data().previousEvaluationId!)}`
              : null;

          return (
            <>
              <win-command-bar
                class="eval-command-bar"
                aria-label="Evaluation actions"
                default-label-position="right"
              >
                <win-app-bar-button
                  icon={iconGlyphs.refresh}
                  label="Refresh"
                  onClick={() => {
                    void evalQuery.refetch();
                  }}
                />
                <Show when={forgeLinks().commitUrl}>
                  {(url) => (
                    <win-app-bar-button
                      icon={iconGlyphs.link}
                      label="Open commit"
                      onClick={() => {
                        openExternalSafe(url());
                      }}
                    />
                  )}
                </Show>
                <Show when={forgeLinks().pullUrl}>
                  {(url) => (
                    <win-app-bar-button
                      icon={iconGlyphs.share}
                      label="Open PR"
                      onClick={() => {
                        openExternalSafe(url());
                      }}
                    />
                  )}
                </Show>
                <Show when={prevHref()}>
                  {(href) => (
                    <win-app-bar-button
                      icon={iconGlyphs.chevronLeft}
                      label="Previous eval"
                      onClick={() => {
                        navigate(href());
                      }}
                    />
                  )}
                </Show>
                <Show when={jsonHref()}>
                  {(href) => (
                    <win-app-bar-button
                      icon={iconGlyphs.document}
                      label="Hydra JSON"
                      onClick={() => {
                        openExternalSafe(href());
                      }}
                    />
                  )}
                </Show>
              </win-command-bar>

              <Show when={data().evaluation.evalError}>
                {(errText) => (
                  <win-info-bar open severity="error" heading="Evaluation error" no-close>
                    <div slot="action">
                      <CopyButton text={errText()} label="Copy error" />
                    </div>
                    <pre class="eval-error-text">{errText()}</pre>
                  </win-info-bar>
                )}
              </Show>

              <Show when={data().evaluation.trustTier === "ephemeral_sandboxed"}>
                <win-info-bar
                  open
                  severity="warning"
                  heading="Ephemeral sandboxed trust tier"
                  message="This evaluation ran without trusted cache write credentials because it targets a pull request or untrusted ref."
                  no-close
                />
              </Show>

              <div class="meta-strip">
                <div class="meta-pair">
                  <span class="meta-label">Status</span>
                  <StatusBadge status={data().evaluation.status} />
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Run</span>
                  <span class="meta-value mono">#{data().evaluation.runSeq}</span>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Commit</span>
                  <span class="meta-value eval-inline-copy">
                    <span class="mono">{shortCommit(data().evaluation.commitSha)}</span>
                    <CopyButton
                      text={data().evaluation.commitSha}
                      label="Copy"
                      appearance="subtle"
                    />
                  </span>
                </div>
                <Show when={data().evaluation.gitRef}>
                  {(gitRef) => (
                    <div class="meta-pair">
                      <span class="meta-label">Ref</span>
                      <span class="meta-value mono">{gitRef()}</span>
                    </div>
                  )}
                </Show>
                <div class="meta-pair">
                  <span class="meta-label">Trust</span>
                  <span class="meta-value">{formatTrustTier(data().evaluation.trustTier)}</span>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Started</span>
                  <span class="meta-value">{formatTimestamp(data().evaluation.startedAt)}</span>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Duration</span>
                  <span class="meta-value">
                    {formatDuration(data().evaluation.startedAt, data().evaluation.finishedAt)}
                  </span>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Builds</span>
                  <BuildCountsInline counts={data().buildCounts} />
                </div>
              </div>

              <Show when={systemBreakdowns().length > 0}>
                <div class="eval-system-breakdown">
                  <For each={systemBreakdowns()}>
                    {(item) => (
                      <span class="eval-system-pill">
                        <span class="mono cell-primary">{item.system}</span>
                        <span class="muted">
                          {item.passed} ok · {item.failed} fail · {item.pending} pending
                        </span>
                      </span>
                    )}
                  </For>
                </div>
              </Show>

              <win-selector-bar
                ref={setSelectorEl}
                class="eval-selector-bar"
                aria-label="Evaluation sections"
                selected-index={selectedTabIndex()}
              >
                <win-selector-bar-item
                  value="changes"
                  icon={iconGlyphs.swap}
                  selected={activeTab() === "changes"}
                >
                  {`Changes (${totalRawChanges()})`}
                </win-selector-bar-item>
                <win-selector-bar-item
                  value="builds"
                  icon={iconGlyphs.table}
                  selected={activeTab() === "builds"}
                >
                  {`All Builds (${data().builds.length})`}
                </win-selector-bar-item>
                <win-selector-bar-item
                  value="workflows"
                  icon={iconGlyphs.tree}
                  selected={activeTab() === "workflows"}
                >
                  {`Workflows (${data().workflows.length})`}
                </win-selector-bar-item>
                <win-selector-bar-item
                  value="flake"
                  icon={iconGlyphs.cache}
                  selected={activeTab() === "flake"}
                >
                  {`Flake Inputs (${flakeRows().length})`}
                </win-selector-bar-item>
                <win-selector-bar-item
                  value="bindings"
                  icon={iconGlyphs.link}
                  selected={activeTab() === "bindings"}
                >
                  {`Bindings (${forgeLinks().bindingGroups.length})`}
                </win-selector-bar-item>
              </win-selector-bar>

              <Show when={activeTab() === "changes"}>
                <section class="section">
                  <EvalFilterToolbar
                    filter={filter()}
                    systems={systems()}
                    onFilterChange={handleFilterChange}
                    onClear={handleClearFilters}
                  />

                  <Show
                    when={diffSections().some((section) => section.rows.length > 0)}
                    fallback={
                      <EmptyState
                        heading={
                          totalRawChanges() === 0
                            ? "No build status changes"
                            : "No matching changes"
                        }
                        message={
                          totalRawChanges() === 0
                            ? "No regressions, fixes, additions, or removals compared to the previous evaluation."
                            : "Try adjusting or clearing your attribute path, system, or status filters."
                        }
                        action={
                          totalRawChanges() === 0 ? (
                            <win-button
                              onClick={() => {
                                updateSearchState(filter(), "builds");
                              }}
                            >
                              View all builds
                            </win-button>
                          ) : (
                            <win-button onClick={handleClearFilters}>Clear filters</win-button>
                          )
                        }
                      />
                    }
                  >
                    <div class="diff-group-list">
                      <For each={diffSections()}>
                        {(section) => (
                          <Show when={section.rows.length > 0}>
                            <DiffSectionExpander
                              section={section}
                              projectSlug={data().project.slug}
                              jobsetName={data().jobset.name}
                            />
                          </Show>
                        )}
                      </For>
                    </div>
                  </Show>
                </section>
              </Show>

              <Show when={activeTab() === "builds"}>
                <section class="section">
                  <EvalFilterToolbar
                    filter={filter()}
                    systems={systems()}
                    onFilterChange={handleFilterChange}
                    onClear={handleClearFilters}
                  />
                  <AllBuildsTable
                    builds={filteredBuilds()}
                    projectSlug={data().project.slug}
                    jobsetName={data().jobset.name}
                  />
                </section>
              </Show>

              <Show when={activeTab() === "workflows"}>
                <section class="section">
                  <WorkflowsTree workflows={data().workflows} />
                </section>
              </Show>

              <Show when={activeTab() === "flake"}>
                <section class="section">
                  <Show
                    when={flakeRows().length > 0}
                    fallback={
                      <EmptyState
                        heading="No flake.lock changes"
                        message={
                          data().flakeLockDiff
                            ? "All locked flake inputs match the previous evaluation."
                            : "No previous flake.lock snapshot is available to compare against."
                        }
                      />
                    }
                  >
                    <div class="data-table-wrap">
                      <table class="data-table">
                        <thead>
                          <tr>
                            <th>Input</th>
                            <th>Change</th>
                            <th>Revision</th>
                            <th>NAR hash</th>
                            <th>Source</th>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={flakeRows()}>
                            {(row) => (
                              <tr>
                                <td class="mono cell-primary">{row.name}</td>
                                <td class="col-nowrap">
                                  <span
                                    class="status-badge"
                                    data-tone={
                                      row.changeKind === "added"
                                        ? "success"
                                        : row.changeKind === "removed"
                                          ? "critical"
                                          : "attention"
                                    }
                                  >
                                    {row.changeLabel}
                                  </span>
                                </td>
                                <td>
                                  <div class="eval-rev-pair">
                                    <span>{shortCommit(row.previousRev)}</span>
                                    <span class="muted" aria-hidden="true">
                                      →
                                    </span>
                                    <span>{shortCommit(row.currentRev)}</span>
                                  </div>
                                </td>
                                <td class="mono-wrap">
                                  <Show when={row.previousNarHash}>
                                    <span class="cell-sub">old: {row.previousNarHash}</span>
                                  </Show>
                                  <Show when={row.currentNarHash}>
                                    <span>new: {row.currentNarHash}</span>
                                  </Show>
                                </td>
                                <td class="mono-wrap">
                                  <Show when={row.uriHref} fallback={<span>{row.uri ?? "—"}</span>}>
                                    {(href) => (
                                      <a href={href()} target="_blank" rel="noopener noreferrer">
                                        {row.uri}
                                      </a>
                                    )}
                                  </Show>
                                </td>
                              </tr>
                            )}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </Show>
                </section>
              </Show>

              <Show when={activeTab() === "bindings"}>
                <section class="section">
                  <Show
                    when={forgeLinks().bindingGroups.length > 0}
                    fallback={
                      <EmptyState
                        heading="No forge bindings"
                        message="No GitHub or Tangled evaluation bindings are attached to this evaluation."
                      />
                    }
                  >
                    <div class="eval-bindings-grid">
                      <For each={forgeLinks().bindingGroups}>
                        {(group) => (
                          <div class="surface-panel">
                            <div class="section-header">
                              <h2 class="section-title">{group.platformLabel}</h2>
                            </div>
                            <dl class="kv-grid">
                              <For each={group.items}>
                                {(item) => (
                                  <div class="kv-item">
                                    <dt>{item.label}</dt>
                                    <dd class="eval-binding-value">
                                      <Show
                                        when={item.href}
                                        fallback={<span class="mono-wrap">{item.value}</span>}
                                      >
                                        {(href) => (
                                          <a
                                            href={href()}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            class="mono-wrap"
                                          >
                                            {item.value}
                                          </a>
                                        )}
                                      </Show>
                                      <Show when={item.copyable}>
                                        <CopyButton
                                          text={item.value}
                                          label="Copy"
                                          appearance="subtle"
                                        />
                                      </Show>
                                    </dd>
                                  </div>
                                )}
                              </For>
                            </dl>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </section>
              </Show>
            </>
          );
        }}
      </Show>
    </div>
  );
}
