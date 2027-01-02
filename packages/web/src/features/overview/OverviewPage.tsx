import type { UiActiveAttempt, UiEvaluationSummary, UiProjectSummary } from "@unici/shared";
import type { JSX } from "@solidjs/web";
import { createEffect, For, Match, Show, Switch } from "solid-js";
import { encodePathSegment, fetchOverview } from "../../api/client.ts";
import { createQuery } from "../../api/query.ts";
import { A } from "../../router/index.tsx";
import { setShellMeta } from "../../theme/preferences.ts";
import {
  BuildCountsInline,
  EmptyState,
  ErrorBanner,
  formatDuration,
  formatForgeLabel,
  formatRelativeTime,
  formatTimestamp,
  LoadingState,
  shortCommit,
  shortId,
  StatusBadge,
} from "../../ui/controls.tsx";

function ActiveAttemptsSection(props: { attempts: readonly UiActiveAttempt[] }): JSX.Element {
  return (
    <section class="section">
      <div class="section-header">
        <h2 class="section-title">Active build attempts</h2>
        <div class="section-actions">
          <win-hyperlink-button href="/infrastructure">Infrastructure</win-hyperlink-button>
        </div>
      </div>
      <Show
        when={props.attempts.length > 0}
        fallback={<p class="idle-note">No build attempts are currently running.</p>}
      >
        <div class="data-table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Job</th>
                <th>Project / Jobset</th>
                <th>Provider</th>
                <th>Status</th>
                <th>Elapsed</th>
              </tr>
            </thead>
            <tbody>
              <For each={props.attempts}>
                {(item) => (
                  <tr>
                    <td>
                      <A
                        class="mono cell-primary"
                        href={`/build/${encodePathSegment(item.attempt.buildId)}`}
                      >
                        {item.attrPath}
                      </A>
                      <span class="cell-sub mono">
                        {item.system} · attempt #{item.attempt.attemptNo}
                      </span>
                    </td>
                    <td class="col-nowrap">
                      <A
                        href={`/jobset/${encodePathSegment(item.projectSlug)}/${encodePathSegment(item.jobsetName)}`}
                      >
                        {item.projectSlug}/{item.jobsetName}
                      </A>
                    </td>
                    <td class="mono col-nowrap">
                      {item.attempt.providerId ?? item.attempt.runnerName ?? "—"}
                    </td>
                    <td class="col-nowrap">
                      <StatusBadge status={item.attempt.status} />
                    </td>
                    <td class="mono col-nowrap" title={formatTimestamp(item.attempt.startedAt)}>
                      {formatDuration(item.attempt.startedAt, item.attempt.finishedAt)}
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </Show>
    </section>
  );
}

function ProjectsTable(props: { projects: readonly UiProjectSummary[] }): JSX.Element {
  return (
    <section class="section">
      <div class="section-header">
        <h2 class="section-title">Projects</h2>
        <div class="section-actions">
          <win-hyperlink-button href="/projects">View all projects</win-hyperlink-button>
        </div>
      </div>
      <Show
        when={props.projects.length > 0}
        fallback={
          <EmptyState
            heading="No public projects"
            message="Connect a GitHub or Tangled repository to begin evaluating flake jobsets."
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
              <For each={props.projects}>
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
                          row.project.displayName && row.project.displayName !== row.project.slug
                        }
                      >
                        <span class="cell-sub">{row.project.displayName}</span>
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
    </section>
  );
}

function RecentEvaluationsTable(props: {
  evaluations: readonly UiEvaluationSummary[];
}): JSX.Element {
  return (
    <section class="section">
      <div class="section-header">
        <h2 class="section-title">Recent evaluations</h2>
        <div class="section-actions">
          <win-hyperlink-button href="/pipelines">Open pipelines</win-hyperlink-button>
        </div>
      </div>
      <Show
        when={props.evaluations.length > 0}
        fallback={
          <EmptyState
            heading="No evaluations yet"
            message="Recent jobset evaluations and build summaries will appear here once ingested."
          />
        }
      >
        <div class="data-table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Evaluation</th>
                <th>Jobset</th>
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
                    <td class="col-nowrap">
                      <A href={`/project/${encodePathSegment(entry.projectSlug)}`}>
                        {entry.projectSlug}
                      </A>
                      <span class="muted"> / </span>
                      <A
                        href={`/jobset/${encodePathSegment(entry.projectSlug)}/${encodePathSegment(entry.jobsetName)}`}
                      >
                        {entry.jobsetName}
                      </A>
                    </td>
                    <td class="mono col-nowrap">{shortCommit(entry.evaluation.commitSha)}</td>
                    <td class="col-nowrap">
                      <StatusBadge status={entry.evaluation.status} />
                    </td>
                    <td>
                      <BuildCountsInline counts={entry.buildCounts} />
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
    </section>
  );
}

export function OverviewPage(): JSX.Element {
  const query = createQuery({
    key: ["overview"],
    fetcher: (signal) => fetchOverview(signal),
  });

  createEffect(
    () => query.data()?.instance.name,
    () => {
      setShellMeta({
        title: "Overview",
        breadcrumbs: [{ label: "Overview" }],
        jsonUrl: "/?format=json",
        backHref: null,
        onRefresh: () => {
          void query.refetch();
        },
      });
    },
  );

  return (
    <Switch>
      <Match when={query.isLoading() && !query.data()}>
        <LoadingState label="Loading overview…" />
      </Match>
      <Match when={query.error() && !query.data()}>
        <ErrorBanner
          heading="Could not load overview"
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

            <div class="status-strip" role="region" aria-label="Instance summary">
              <div class="status-strip-item">
                <span class="status-strip-label">Projects</span>
                <span class="status-strip-value">{data().counts.projects}</span>
              </div>
              <div class="status-strip-item">
                <span class="status-strip-label">Jobsets</span>
                <span class="status-strip-value">{data().counts.jobsets}</span>
              </div>
              <div class="status-strip-item">
                <span class="status-strip-label">Running evals</span>
                <span
                  class="status-strip-value"
                  data-tone={data().counts.runningEvaluations > 0 ? "attention" : undefined}
                >
                  {data().counts.runningEvaluations}
                </span>
              </div>
              <div class="status-strip-item">
                <span class="status-strip-label">Active attempts</span>
                <span
                  class="status-strip-value"
                  data-tone={data().counts.activeAttempts > 0 ? "attention" : undefined}
                >
                  {data().counts.activeAttempts}
                </span>
              </div>
              <div class="status-strip-item">
                <span class="status-strip-label">Providers</span>
                <span class="status-strip-value">{data().counts.providers}</span>
              </div>
              <div class="status-strip-item">
                <span class="status-strip-label">Caches</span>
                <span class="status-strip-value">{data().counts.caches}</span>
              </div>
            </div>

            <ActiveAttemptsSection attempts={data().activeAttempts} />
            <ProjectsTable projects={data().projects} />
            <RecentEvaluationsTable evaluations={data().recentEvaluations} />
          </>
        )}
      </Match>
    </Switch>
  );
}
