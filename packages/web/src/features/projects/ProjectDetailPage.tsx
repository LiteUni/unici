import type { JSX } from "@solidjs/web";
import { createEffect, For, Match, Show, Switch } from "solid-js";
import { encodePathSegment, fetchProjectDetail } from "../../api/client.ts";
import { createQuery } from "../../api/query.ts";
import { A, useParams } from "../../router/index.tsx";
import { setShellMeta } from "../../theme/preferences.ts";
import {
  BuildCountsInline,
  EmptyState,
  ErrorBanner,
  formatForgeLabel,
  formatRelativeTime,
  formatTimestamp,
  LoadingState,
  ShieldPreview,
  shortCommit,
  shortId,
  StatusBadge,
} from "../../ui/controls.tsx";

function safeExternalUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  for (let index = 0; index < trimmed.length; index += 1) {
    const code = trimmed.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f || code === 92) {
      return null;
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function ProjectDetailPage(): JSX.Element {
  const params = useParams();
  const projectSlug = () => params.project ?? "";

  const query = createQuery({
    key: () => ["project", projectSlug()],
    enabled: () => projectSlug().length > 0,
    fetcher: (signal) => fetchProjectDetail(projectSlug(), signal),
    autoRefresh: true,
  });

  createEffect(
    () => query.data()?.project.slug ?? projectSlug(),
    (slug) => {
      setShellMeta({
        title: slug,
        breadcrumbs: [
          { label: "Overview", href: "/" },
          { label: "Projects", href: "/projects" },
          { label: slug },
        ],
        backHref: "/projects",
        jsonUrl: `/project/${encodePathSegment(slug)}?format=json`,
        onRefresh: () => {
          void query.refetch();
        },
      });
    },
  );

  return (
    <Switch>
      <Match when={query.isLoading() && !query.data()}>
        <LoadingState label="Loading project…" />
      </Match>
      <Match when={query.error() && !query.data()}>
        <ErrorBanner
          heading="Could not load project"
          error={query.error()}
          onRetry={() => {
            void query.refetch();
          }}
        />
      </Match>
      <Match when={query.data()}>
        {(data) => {
          const repoHref = () => safeExternalUrl(data().project.repoUrl);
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
                  <span class="meta-label">Forge</span>
                  <span class="meta-value">{formatForgeLabel(data().project.forge)}</span>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Default branch</span>
                  <span class="meta-value mono">{data().project.defaultBranch}</span>
                </div>
                <div class="meta-pair">
                  <span class="meta-label">Repository</span>
                  <Show
                    when={repoHref()}
                    fallback={
                      <span class="meta-value mono-wrap">{data().project.repoUrl || "—"}</span>
                    }
                  >
                    {(href) => (
                      <a
                        class="meta-value mono-wrap"
                        href={href()}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {data().project.repoUrl}
                      </a>
                    )}
                  </Show>
                </div>
              </div>

              <Show when={data().project.description}>
                <p class="muted" style="margin: 0">
                  {data().project.description}
                </p>
              </Show>

              <section class="section">
                <div class="section-header">
                  <h2 class="section-title">Jobsets</h2>
                </div>
                <Show
                  when={data().jobsets.length > 0}
                  fallback={
                    <EmptyState
                      heading="No jobsets configured"
                      message="This project has not registered any jobsets yet."
                    />
                  }
                >
                  <div class="data-table-wrap">
                    <table class="data-table">
                      <thead>
                        <tr>
                          <th>Jobset</th>
                          <th>Branch</th>
                          <th class="col-num">Evals</th>
                          <th class="col-num">Scheduled</th>
                          <th class="col-num">Succeeded</th>
                          <th class="col-num">Failed</th>
                          <th>Last checked</th>
                          <th>Shield</th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={data().jobsets}>
                          {(entry) => {
                            const jobsetHref = `/jobset/${encodePathSegment(data().project.slug)}/${encodePathSegment(entry.jobset.name)}`;
                            return (
                              <tr>
                                <td>
                                  <A class="cell-primary" href={jobsetHref}>
                                    {entry.jobset.name}
                                  </A>
                                  <Show when={entry.jobset.description}>
                                    <span class="cell-sub">{entry.jobset.description}</span>
                                  </Show>
                                </td>
                                <td class="mono col-nowrap">
                                  {entry.jobset.branch ?? data().project.defaultBranch}
                                </td>
                                <td class="col-num">{entry.counts.evalCount}</td>
                                <td class="col-num">{entry.counts.scheduledCount}</td>
                                <td class="col-num">{entry.counts.succeededCount}</td>
                                <td class="col-num">{entry.counts.failedCount}</td>
                                <td
                                  class="col-nowrap muted"
                                  title={formatTimestamp(entry.counts.lastCheckedAtMs)}
                                >
                                  {formatRelativeTime(entry.counts.lastCheckedAtMs)}
                                </td>
                                <td class="col-nowrap">
                                  <ShieldPreview
                                    shieldPath={`${jobsetHref}/shield`}
                                    linkPath={jobsetHref}
                                    label={`${data().project.slug}/${entry.jobset.name}`}
                                  />
                                </td>
                              </tr>
                            );
                          }}
                        </For>
                      </tbody>
                    </table>
                  </div>
                </Show>
              </section>

              <section class="section">
                <div class="section-header">
                  <h2 class="section-title">Recent evaluations</h2>
                </div>
                <Show
                  when={data().recentEvaluations.length > 0}
                  fallback={
                    <EmptyState
                      heading="No evaluations yet"
                      message="Evaluations for this project will appear here once triggered."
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
                        <For each={data().recentEvaluations}>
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
                                <A
                                  href={`/jobset/${encodePathSegment(data().project.slug)}/${encodePathSegment(entry.jobsetName)}`}
                                >
                                  {entry.jobsetName}
                                </A>
                              </td>
                              <td class="mono col-nowrap">
                                {shortCommit(entry.evaluation.commitSha)}
                              </td>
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

              <win-expander
                header={`Resource ledger escalations (${data().resourceLedger.length})`}
                horizontal-content-alignment="stretch"
                style="width: 100%"
              >
                <Show
                  when={data().resourceLedger.length > 0}
                  fallback={
                    <p class="muted" style="margin: 0">
                      No jobs in this project have escalated resource requirements.
                    </p>
                  }
                >
                  <div class="data-table-wrap">
                    <table class="data-table">
                      <thead>
                        <tr>
                          <th>Job</th>
                          <th>System</th>
                          <th class="col-num">Min memory</th>
                          <th class="col-num">Min disk</th>
                          <th class="col-num">Min timeout</th>
                          <th>Last failure</th>
                          <th class="col-num">Escalations</th>
                          <th>Updated</th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={data().resourceLedger}>
                          {(entry) => (
                            <tr>
                              <td class="mono">{entry.attrPath}</td>
                              <td class="mono col-nowrap">{entry.system}</td>
                              <td class="col-num">{entry.minMemoryMb} MiB</td>
                              <td class="col-num">{entry.minDiskGb} GiB</td>
                              <td class="col-num">{entry.minTimeoutSec}s</td>
                              <td class="col-nowrap">
                                <Show when={entry.lastFailureKind} fallback="—">
                                  {(kind) => <StatusBadge status={kind()} />}
                                </Show>
                              </td>
                              <td class="col-num">{entry.escalationCount}</td>
                              <td class="col-nowrap muted" title={formatTimestamp(entry.updatedAt)}>
                                {formatRelativeTime(entry.updatedAt)}
                              </td>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </table>
                  </div>
                </Show>
              </win-expander>
            </>
          );
        }}
      </Match>
    </Switch>
  );
}
