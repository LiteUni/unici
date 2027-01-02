import type { JSX } from "@solidjs/web";
import { createEffect, For, Match, Show, Switch } from "solid-js";
import { encodePathSegment, fetchJobsetEvals } from "../../api/client.ts";
import { createQuery } from "../../api/query.ts";
import { A, useParams, useSearchParams } from "../../router/index.tsx";
import { setShellMeta } from "../../theme/preferences.ts";
import {
  BuildCountsInline,
  EmptyState,
  ErrorBanner,
  formatDuration,
  formatRelativeTime,
  formatTimestamp,
  LoadingState,
  shortCommit,
  shortId,
  StatusBadge,
} from "../../ui/controls.tsx";

const pageSize = 20;

function readCursor(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw && raw.length > 0 ? raw : null;
}

export function JobsetEvalsPage(): JSX.Element {
  const params = useParams();
  const [searchParams, setSearchParams] = useSearchParams();

  const projectSlug = () => params.project ?? "";
  const jobsetName = () => params.jobset ?? "";
  const cursor = () => readCursor(searchParams.cursor);

  const query = createQuery({
    key: () => ["jobset-evals", projectSlug(), jobsetName(), cursor()],
    enabled: () => projectSlug().length > 0 && jobsetName().length > 0,
    fetcher: (signal) =>
      fetchJobsetEvals(projectSlug(), jobsetName(), { limit: pageSize, cursor: cursor() }, signal),
    autoRefresh: () => cursor() === null,
  });

  createEffect(
    () => ({ project: projectSlug(), jobset: jobsetName(), cursor: cursor() }),
    ({ project, jobset, cursor: cur }) => {
      const basePath = `/jobset/${encodePathSegment(project)}/${encodePathSegment(jobset)}`;
      const jsonPath = cur
        ? `${basePath}/evals?limit=${pageSize}&cursor=${encodeURIComponent(cur)}&format=json`
        : `${basePath}/evals?limit=${pageSize}&format=json`;
      setShellMeta({
        title: `${jobset} evaluations`,
        breadcrumbs: [
          { label: "Overview", href: "/" },
          { label: "Projects", href: "/projects" },
          { label: project, href: `/project/${encodePathSegment(project)}` },
          { label: jobset, href: basePath },
          { label: "Evaluations" },
        ],
        backHref: basePath,
        jsonUrl: jsonPath,
        onRefresh: () => {
          void query.refetch();
        },
      });
    },
  );

  return (
    <Switch>
      <Match when={query.isLoading() && !query.data()}>
        <LoadingState label="Loading evaluations…" />
      </Match>
      <Match when={query.error() && !query.data()}>
        <ErrorBanner
          heading="Could not load evaluations"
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

            <Show
              when={data().evaluations.length > 0}
              fallback={
                <EmptyState
                  heading="No evaluations found"
                  message={
                    cursor()
                      ? "This cursor page has no evaluations. Return to the first page."
                      : "This jobset has not recorded any evaluations yet."
                  }
                  action={
                    cursor() ? (
                      <win-button
                        onClick={() => {
                          setSearchParams({ cursor: undefined });
                        }}
                      >
                        First page
                      </win-button>
                    ) : undefined
                  }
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
                      <th>Duration</th>
                      <th>Started</th>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={data().evaluations}>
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
                          <td class="mono col-nowrap">
                            {formatDuration(
                              entry.evaluation.startedAt,
                              entry.evaluation.finishedAt,
                            )}
                          </td>
                          <td
                            class="col-nowrap muted"
                            title={formatTimestamp(entry.evaluation.startedAt)}
                          >
                            {formatRelativeTime(entry.evaluation.startedAt)}
                          </td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            </Show>

            <div class="pagination-row">
              <div class="inline-actions">
                <win-button
                  disabled={!cursor()}
                  onClick={() => {
                    setSearchParams({ cursor: undefined });
                  }}
                >
                  First page
                </win-button>
                <win-button
                  disabled={!cursor()}
                  onClick={() => {
                    if (window.history.length > 1) {
                      window.history.back();
                    } else {
                      setSearchParams({ cursor: undefined });
                    }
                  }}
                >
                  Previous
                </win-button>
              </div>
              <win-button
                disabled={!data().nextCursor}
                onClick={() => {
                  const next = data().nextCursor;
                  if (next) {
                    setSearchParams({ cursor: next });
                  }
                }}
              >
                Next
              </win-button>
            </div>
          </>
        )}
      </Match>
    </Switch>
  );
}
