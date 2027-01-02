import type { WinComboBox } from "@winonweb/components/combo-box.js";
import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, Match, Show, Switch } from "solid-js";
import { encodeJobPath, encodePathSegment, fetchJobHistory } from "../../api/client.ts";
import { createQuery } from "../../api/query.ts";
import { A, useParams, useSearchParams } from "../../router/index.tsx";
import { setShellMeta } from "../../theme/preferences.ts";
import {
  bindWinEvents,
  CodeBlock,
  EmptyState,
  ErrorBanner,
  formatBytes,
  formatDuration,
  formatRelativeTime,
  formatTimestamp,
  LoadingState,
  ShieldPreview,
  shortCommit,
  StatusBadge,
} from "../../ui/controls.tsx";

function decodeAttrPath(raw: string | undefined): string {
  if (!raw) {
    return "";
  }
  const trimmed = raw.startsWith("/") ? raw.slice(1) : raw;
  return trimmed
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");
}

function readParam(value: string | string[] | undefined): string {
  if (Array.isArray(value)) {
    return value[0] ?? "";
  }
  return value ?? "";
}

export function JobHistoryPage(): JSX.Element {
  const params = useParams();
  const [searchParams, setSearchParams] = useSearchParams();

  const projectSlug = () => params.project ?? "";
  const jobsetName = () => params.jobset ?? "";
  const attrPath = () => decodeAttrPath(params.job);
  const systemFilter = () => readParam(searchParams.system);

  const [systemEl, setSystemEl] = createSignal<WinComboBox>();

  const query = createQuery({
    key: () => ["job-history", projectSlug(), jobsetName(), attrPath(), systemFilter()],
    enabled: () => projectSlug().length > 0 && jobsetName().length > 0 && attrPath().length > 0,
    fetcher: (signal) =>
      fetchJobHistory(
        projectSlug(),
        jobsetName(),
        attrPath(),
        { system: systemFilter() || undefined },
        signal,
      ),
    autoRefresh: true,
  });

  createEffect(
    () => ({
      project: projectSlug(),
      jobset: jobsetName(),
      job: attrPath(),
      system: systemFilter(),
    }),
    ({ project, jobset, job, system }) => {
      const jobsetHref = `/jobset/${encodePathSegment(project)}/${encodePathSegment(jobset)}`;
      const encodedJob = encodeJobPath(job);
      const jsonQs = system ? `?system=${encodeURIComponent(system)}&format=json` : "?format=json";
      setShellMeta({
        title: job || "Job history",
        breadcrumbs: [
          { label: "Overview", href: "/" },
          { label: "Projects", href: "/projects" },
          { label: project, href: `/project/${encodePathSegment(project)}` },
          { label: jobset, href: jobsetHref },
          { label: job },
        ],
        backHref: jobsetHref,
        jsonUrl: `/job/${encodePathSegment(project)}/${encodePathSegment(jobset)}/${encodedJob}${jsonQs}`,
        onRefresh: () => {
          void query.refetch();
        },
      });
    },
  );

  createEffect(systemFilter, (external) => {
    const combo = systemEl();
    if (combo && combo.value !== external) {
      combo.value = external;
    }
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

  return (
    <Switch>
      <Match when={query.isLoading() && !query.data()}>
        <LoadingState label="Loading job history…" />
      </Match>
      <Match when={query.error() && !query.data()}>
        <ErrorBanner
          heading="Could not load job history"
          error={query.error()}
          onRetry={() => {
            void query.refetch();
          }}
        />
      </Match>
      <Match when={query.data()}>
        {(data) => {
          const jobLinkPath = () => {
            const base = `/job/${encodePathSegment(data().project.slug)}/${encodePathSegment(data().jobset.name)}/${encodeJobPath(data().attrPath)}`;
            return systemFilter() ? `${base}?system=${encodeURIComponent(systemFilter())}` : base;
          };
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

              <div class="filter-bar">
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
                  <For each={data().availableSystems}>
                    {(sys) => (
                      <win-combo-box-item value={sys} selected={systemFilter() === sys}>
                        {sys}
                      </win-combo-box-item>
                    )}
                  </For>
                </win-combo-box>

                <div class="filter-actions">
                  <Show when={data().latestBuild}>
                    {(latest) => (
                      <win-hyperlink-button href={`/build/${encodePathSegment(latest().build.id)}`}>
                        Latest build
                      </win-hyperlink-button>
                    )}
                  </Show>
                  <Show when={data().latestFinishedBuild}>
                    {(finished) => (
                      <win-hyperlink-button
                        href={`/build/${encodePathSegment(finished().build.id)}`}
                      >
                        Latest finished
                      </win-hyperlink-button>
                    )}
                  </Show>
                  <ShieldPreview
                    shieldPath={data().shieldUrl}
                    linkPath={jobLinkPath()}
                    label={data().attrPath}
                  />
                </div>
              </div>

              <Show when={data().reproCommand}>
                {(cmd) => <CodeBlock label="Reproduce locally" code={cmd()} />}
              </Show>

              <section class="section">
                <div class="section-header">
                  <h2 class="section-title">Latest outputs</h2>
                </div>
                <Show
                  when={data().latestOutputs.length > 0}
                  fallback={
                    <EmptyState
                      heading="No recorded outputs"
                      message="Build outputs appear here after a build finishes and publishes store paths."
                    />
                  }
                >
                  <div class="data-table-wrap">
                    <table class="data-table">
                      <thead>
                        <tr>
                          <th>Output</th>
                          <th>Store path</th>
                          <th>NAR hash</th>
                          <th class="col-num">NAR size</th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={data().latestOutputs}>
                          {(output) => (
                            <tr>
                              <td class="mono col-nowrap">{output.name}</td>
                              <td class="mono-wrap">{output.outPath}</td>
                              <td class="mono-wrap">{output.narHash ?? "—"}</td>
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
                <div class="section-header">
                  <h2 class="section-title">Build history</h2>
                </div>
                <Show
                  when={data().history.length > 0}
                  fallback={
                    <EmptyState
                      heading="No builds recorded"
                      message="Try switching the system filter or wait for the next evaluation."
                    />
                  }
                >
                  <div class="data-table-wrap">
                    <table class="data-table">
                      <thead>
                        <tr>
                          <th>Build</th>
                          <th>Evaluation</th>
                          <th>Commit</th>
                          <th>System</th>
                          <th>Status</th>
                          <th class="col-num">Attempts</th>
                          <th>Duration</th>
                          <th>Created</th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={data().history}>
                          {(entry) => (
                            <tr>
                              <td class="mono col-nowrap">
                                <A
                                  class="cell-primary"
                                  href={`/build/${encodePathSegment(entry.build.id)}`}
                                >
                                  {entry.build.nixName}
                                </A>
                              </td>
                              <td class="mono col-nowrap">
                                <A href={`/eval/${encodePathSegment(entry.evaluation.id)}`}>
                                  #{entry.evaluation.runSeq}
                                </A>
                              </td>
                              <td class="mono col-nowrap">
                                {shortCommit(entry.evaluation.commitSha)}
                              </td>
                              <td class="mono col-nowrap">{entry.build.system}</td>
                              <td class="col-nowrap">
                                <StatusBadge
                                  status={entry.build.status}
                                  isCached={entry.build.isCached}
                                />
                              </td>
                              <td class="col-num">{entry.attempts.length}</td>
                              <td class="mono col-nowrap">
                                {formatDuration(entry.build.createdAt, entry.build.finishedAt)}
                              </td>
                              <td
                                class="col-nowrap muted"
                                title={formatTimestamp(entry.build.createdAt)}
                              >
                                {formatRelativeTime(entry.build.createdAt)}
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
      </Match>
    </Switch>
  );
}
