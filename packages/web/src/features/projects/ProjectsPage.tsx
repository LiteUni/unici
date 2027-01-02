import type { ForgeKind } from "@unici/shared";
import type {
  SegmentedSelectionChangedDetail,
  WinSegmented,
} from "@winonweb/components/segmented.js";
import type { WinTextBox } from "@winonweb/components/text-box.js";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { encodePathSegment, fetchOverview } from "../../api/client.ts";
import { createQuery } from "../../api/query.ts";
import { A } from "../../router/index.tsx";
import { setShellMeta } from "../../theme/preferences.ts";
import {
  bindWinEvents,
  EmptyState,
  ErrorBanner,
  formatForgeLabel,
  formatRelativeTime,
  formatTimestamp,
  LoadingState,
  shortCommit,
  StatusBadge,
} from "../../ui/controls.tsx";

type ForgeFilter = "all" | ForgeKind;

const forgeFilterOptions: readonly { value: ForgeFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "github", label: "GitHub" },
  { value: "tangled", label: "Tangled" },
  { value: "other", label: "Other" },
];

export function ProjectsPage(): JSX.Element {
  const [searchText, setSearchText] = createSignal("");
  const [forgeFilter, setForgeFilter] = createSignal<ForgeFilter>("all");
  const [searchEl, setSearchEl] = createSignal<WinTextBox>();
  const [forgeEl, setForgeEl] = createSignal<WinSegmented>();

  const query = createQuery({
    key: ["overview"],
    fetcher: (signal) => fetchOverview(signal),
    autoRefresh: true,
  });

  createEffect(
    () => query.data()?.projects.length,
    () => {
      setShellMeta({
        title: "Projects",
        breadcrumbs: [{ label: "Overview", href: "/" }, { label: "Projects" }],
        backHref: "/",
        jsonUrl: null,
        onRefresh: () => {
          void query.refetch();
        },
      });
    },
  );

  bindWinEvents(searchEl, (el, signal) => {
    el.addEventListener(
      "input",
      (event) => {
        const target = event.currentTarget as WinTextBox;
        setSearchText(target.value);
      },
      { signal },
    );
  });

  bindWinEvents(forgeEl, (el, signal) => {
    el.addEventListener(
      "selectionchanged",
      (event) => {
        const detail = (event as CustomEvent<SegmentedSelectionChangedDetail>).detail;
        const val = detail.item?.value;
        if (val === "all" || val === "github" || val === "tangled" || val === "other") {
          setForgeFilter(val);
        }
      },
      { signal },
    );
  });

  const filteredProjects = createMemo(() => {
    const all = query.data()?.projects ?? [];
    const term = searchText().trim().toLowerCase();
    const forge = forgeFilter();
    return all.filter((entry) => {
      if (forge !== "all" && entry.project.forge !== forge) {
        return false;
      }
      if (term.length === 0) {
        return true;
      }
      return (
        entry.project.slug.toLowerCase().includes(term) ||
        entry.project.displayName.toLowerCase().includes(term) ||
        entry.project.description.toLowerCase().includes(term) ||
        entry.project.defaultBranch.toLowerCase().includes(term)
      );
    });
  });

  const hasFilters = () => searchText().trim().length > 0 || forgeFilter() !== "all";

  function clearFilters(): void {
    setSearchText("");
    setForgeFilter("all");
    const box = searchEl();
    if (box) {
      box.value = "";
    }
    const seg = forgeEl();
    if (seg) {
      seg.selectedIndex = 0;
    }
  }

  return (
    <Switch>
      <Match when={query.isLoading() && !query.data()}>
        <LoadingState label="Loading projects…" />
      </Match>
      <Match when={query.error() && !query.data()}>
        <ErrorBanner
          heading="Could not load projects"
          error={query.error()}
          onRetry={() => {
            void query.refetch();
          }}
        />
      </Match>
      <Match when={query.data()}>
        {(data) => (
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

            <div class="filter-bar">
              <win-text-box
                ref={setSearchEl}
                class="filter-field"
                type="search"
                header="Search"
                placeholder="Filter by name, branch, or description"
                value={searchText()}
              />

              <div class="filter-actions">
                <win-segmented
                  ref={setForgeEl}
                  aria-label="Filter by forge"
                  selected-index={forgeFilterOptions.findIndex(
                    (option) => option.value === forgeFilter(),
                  )}
                >
                  <For each={forgeFilterOptions}>
                    {(option) => (
                      <win-segmented-item
                        value={option.value}
                        selected={forgeFilter() === option.value}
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

            <Show
              when={filteredProjects().length > 0}
              fallback={
                <EmptyState
                  heading={
                    data().projects.length === 0 ? "No public projects" : "No matching projects"
                  }
                  message={
                    data().projects.length === 0
                      ? "Public projects appear here after their first repository configuration or webhook event."
                      : "Adjust the search query or forge filter to see more projects."
                  }
                  action={
                    hasFilters() ? (
                      <win-button onClick={clearFilters}>Clear filters</win-button>
                    ) : undefined
                  }
                />
              }
            >
              <div class="data-table-wrap">
                <table class="data-table">
                  <thead>
                    <tr>
                      <th>Project</th>
                      <th>Forge</th>
                      <th>Branch</th>
                      <th class="col-num">Jobsets</th>
                      <th>Latest evaluation</th>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={filteredProjects()}>
                      {(row) => (
                        <tr>
                          <td>
                            <A
                              class="cell-primary"
                              href={`/project/${encodePathSegment(row.project.slug)}`}
                            >
                              {row.project.slug}
                            </A>
                            <Show
                              when={
                                row.project.description ||
                                row.project.displayName !== row.project.slug
                              }
                            >
                              <span class="cell-sub">
                                {row.project.description || row.project.displayName}
                              </span>
                            </Show>
                          </td>
                          <td class="col-nowrap">{formatForgeLabel(row.project.forge)}</td>
                          <td class="mono col-nowrap">{row.project.defaultBranch}</td>
                          <td class="col-num">{row.jobsetCount}</td>
                          <td>
                            <Show
                              when={row.latestEvaluation}
                              fallback={<span class="muted">No evaluations yet</span>}
                            >
                              {(latest) => (
                                <div class="inline-actions">
                                  <StatusBadge status={latest().evaluation.status} />
                                  <A
                                    class="mono"
                                    href={`/eval/${encodePathSegment(latest().evaluation.id)}`}
                                  >
                                    {shortCommit(latest().evaluation.commitSha)}
                                  </A>
                                  <span
                                    class="muted"
                                    title={formatTimestamp(latest().evaluation.startedAt)}
                                  >
                                    {formatRelativeTime(latest().evaluation.startedAt)}
                                  </span>
                                </div>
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
          </>
        )}
      </Match>
    </Switch>
  );
}
