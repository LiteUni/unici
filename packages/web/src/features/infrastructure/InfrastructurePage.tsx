import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { encodeJobPath, fetchInfrastructure } from "../../api/client.ts";
import { createQuery } from "../../api/query.ts";
import { A } from "../../router/index.tsx";
import { setActiveAttemptCount, setShellMeta } from "../../theme/preferences.ts";
import {
  CopyButton,
  EmptyState,
  ErrorBanner,
  formatDuration,
  formatRelativeTime,
  formatTimestamp,
  formatTrustTier,
  getStatusMeta,
  LoadingState,
  StatusBadge,
} from "../../ui/controls.tsx";
import {
  formatCacheKind,
  formatCooldownCountdown,
  formatMemoryMb,
  formatProviderKind,
  formatTimeoutSec,
  isProviderCooldownActive,
  summarizeInfrastructure,
} from "./helpers.ts";
import "./infrastructure.css";

export function InfrastructurePage(): JSX.Element {
  const [nowMs, setNowMs] = createSignal(Date.now());

  const infraQuery = createQuery({
    key: ["infrastructure"],
    fetcher: (signal) => fetchInfrastructure(signal),
    autoRefresh: true,
  });

  createEffect(
    () => infraQuery.data()?.activeAttempts.length,
    (count) => {
      if (count !== undefined) {
        setActiveAttemptCount(count);
      }
    },
  );

  createEffect(
    () => infraQuery.refetch,
    () => {
      setShellMeta({
        title: "Infrastructure",
        breadcrumbs: [{ label: "Infrastructure" }],
        jsonUrl: null,
        backHref: "/",
        onRefresh: () => {
          void infraQuery.refetch();
        },
      });
    },
  );

  const hasActiveCooldown = createMemo(() => {
    const providers = infraQuery.data()?.providers ?? [];
    return providers.some((provider) => isProviderCooldownActive(provider, nowMs()));
  });

  createEffect(hasActiveCooldown, (active) => {
    if (!active || typeof window === "undefined") {
      return;
    }
    const timerId = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        setNowMs(Date.now());
      }
    }, 1000);
    return () => {
      window.clearInterval(timerId);
    };
  });

  createEffect(
    () => infraQuery.data(),
    (data) => {
      if (data) {
        setNowMs(Date.now());
      }
    },
  );

  const summary = createMemo(() => {
    const data = infraQuery.data();
    return data ? summarizeInfrastructure(data, nowMs()) : null;
  });

  return (
    <div class="infra-page">
      <Show when={infraQuery.isLoading()}>
        <LoadingState label="Loading infrastructure status…" />
      </Show>

      <Show when={infraQuery.error()}>
        {(err) => (
          <ErrorBanner
            heading="Could not load infrastructure"
            error={err()}
            onRetry={() => {
              void infraQuery.refetch();
            }}
          />
        )}
      </Show>

      <Show when={infraQuery.data()}>
        {(data) => (
          <>
            <Show when={summary()}>
              {(stats) => (
                <div class="status-strip">
                  <div class="status-strip-item">
                    <span class="status-strip-label">Active attempts</span>
                    <span
                      class="status-strip-value"
                      data-tone={stats().activeAttempts > 0 ? "attention" : undefined}
                    >
                      {stats().activeAttempts}
                    </span>
                  </div>
                  <div class="status-strip-item">
                    <span class="status-strip-label">Providers ready</span>
                    <span class="status-strip-value">{stats().readyProviders}</span>
                  </div>
                  <div class="status-strip-item">
                    <span class="status-strip-label">Cooling down</span>
                    <span
                      class="status-strip-value"
                      data-tone={stats().coolingProviders > 0 ? "caution" : undefined}
                    >
                      {stats().coolingProviders}
                    </span>
                  </div>
                  <div class="status-strip-item">
                    <span class="status-strip-label">Binary caches</span>
                    <span class="status-strip-value">{stats().caches}</span>
                  </div>
                  <div class="status-strip-item">
                    <span class="status-strip-label">Escalated jobs</span>
                    <span class="status-strip-value">{stats().escalatedJobs}</span>
                  </div>
                </div>
              )}
            </Show>

            <section class="section">
              <div class="section-header">
                <h2 class="section-title">Active build attempts</h2>
              </div>
              <Show
                when={data().activeAttempts.length > 0}
                fallback={
                  <EmptyState
                    heading="No active build attempts"
                    message="Queued and running runner attempts appear here while builds are executing."
                  />
                }
              >
                <div class="data-table-wrap">
                  <table class="data-table">
                    <thead>
                      <tr>
                        <th>Build</th>
                        <th>Project / Jobset</th>
                        <th>System</th>
                        <th>Attempt</th>
                        <th>Status</th>
                        <th>Provider / Runner</th>
                        <th>Heartbeat</th>
                        <th class="col-num">Elapsed</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={data().activeAttempts}>
                        {(item) => (
                          <tr>
                            <td>
                              <A
                                href={`/build/${encodeURIComponent(item.attempt.buildId)}`}
                                class="cell-primary"
                              >
                                {item.attrPath}
                              </A>
                            </td>
                            <td class="col-nowrap">
                              <A
                                href={`/jobset/${encodeURIComponent(item.projectSlug)}/${encodeURIComponent(item.jobsetName)}`}
                              >
                                {item.projectSlug} / {item.jobsetName}
                              </A>
                            </td>
                            <td class="col-nowrap mono">
                              <A
                                href={`/job/${encodeURIComponent(item.projectSlug)}/${encodeURIComponent(item.jobsetName)}/${encodeJobPath(item.attrPath)}?system=${encodeURIComponent(item.system)}`}
                              >
                                {item.system}
                              </A>
                            </td>
                            <td class="col-nowrap mono">#{item.attempt.attemptNo}</td>
                            <td class="col-nowrap">
                              <StatusBadge status={item.attempt.status} />
                            </td>
                            <td>
                              <span class="mono">{item.attempt.providerId ?? "—"}</span>
                              <Show when={item.attempt.runnerName}>
                                {(runner) => <span class="cell-sub mono">{runner()}</span>}
                              </Show>
                            </td>
                            <td class="col-nowrap">
                              {item.attempt.lastHeartbeatAt !== null
                                ? formatRelativeTime(item.attempt.lastHeartbeatAt)
                                : "—"}
                            </td>
                            <td class="col-num">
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

            <section class="section">
              <div class="section-header">
                <h2 class="section-title">Compute providers</h2>
              </div>
              <Show
                when={data().providers.length > 0}
                fallback={
                  <EmptyState
                    heading="No compute providers configured"
                    message="Configure CircleCI, Codemagic, or CNB providers to dispatch builds."
                  />
                }
              >
                <div class="infra-providers-grid">
                  <For each={data().providers}>
                    {(provider) => {
                      const cooldownInfo = () =>
                        provider.cooldown
                          ? formatCooldownCountdown(provider.cooldown.cooldownUntil, nowMs())
                          : null;

                      return (
                        <article class="infra-provider-card">
                          <div class="infra-provider-header">
                            <div class="infra-provider-title">
                              <span class="infra-provider-name mono">{provider.id}</span>
                              <span class="infra-provider-kind">
                                {formatProviderKind(provider.kind)} · priority {provider.priority}
                              </span>
                            </div>
                            <div class="inline-actions">
                              <Show when={!provider.enabled}>
                                <span class="status-badge" data-tone="neutral">
                                  Disabled
                                </span>
                              </Show>
                              <Show when={provider.enabled && !provider.configured}>
                                <span class="status-badge" data-tone="caution">
                                  Unconfigured
                                </span>
                              </Show>
                              <Show when={cooldownInfo()?.active}>
                                <span class="status-badge" data-tone="caution">
                                  Cooldown
                                </span>
                              </Show>
                            </div>
                          </div>

                          <Show when={provider.cooldown && cooldownInfo()?.active}>
                            <win-info-bar
                              open
                              severity="warning"
                              heading={`Cooldown: ${cooldownInfo()!.label}`}
                              message={`${provider.cooldown!.reason ?? "Provider temporarily paused."} Expires ${formatTimestamp(provider.cooldown!.cooldownUntil)}.`}
                              no-close
                            />
                          </Show>

                          <dl class="kv-grid">
                            <div class="kv-item">
                              <dt>Capabilities</dt>
                              <dd class="mono">
                                {formatMemoryMb(provider.maxMemoryMb)} RAM · {provider.maxDiskGb}{" "}
                                GiB disk · {formatTimeoutSec(provider.maxTimeoutSec)} max
                              </dd>
                            </div>
                            <div class="kv-item">
                              <dt>Trust tiers</dt>
                              <dd>
                                <div class="infra-chip-list">
                                  <For each={provider.trustTiers}>
                                    {(tier) => (
                                      <span class="infra-chip">{formatTrustTier(tier)}</span>
                                    )}
                                  </For>
                                </div>
                              </dd>
                            </div>
                            <div class="kv-item">
                              <dt>Systems</dt>
                              <dd>
                                <div class="infra-chip-list">
                                  <For each={provider.systems}>
                                    {(system) => <span class="infra-chip mono">{system}</span>}
                                  </For>
                                </div>
                              </dd>
                            </div>
                            <div class="kv-item">
                              <dt>Allowed projects</dt>
                              <dd>
                                <Show
                                  when={provider.allowedProjects.length > 0}
                                  fallback={<span class="muted">All projects</span>}
                                >
                                  <div class="infra-chip-list">
                                    <For each={provider.allowedProjects}>
                                      {(slug) => <span class="infra-chip mono">{slug}</span>}
                                    </For>
                                  </div>
                                </Show>
                              </dd>
                            </div>
                            <Show when={provider.endpointOrigin}>
                              {(origin) => (
                                <div class="kv-item">
                                  <dt>Endpoint</dt>
                                  <dd class="mono-wrap">{origin()}</dd>
                                </div>
                              )}
                            </Show>
                          </dl>
                        </article>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </section>

            <section class="section">
              <div class="section-header">
                <h2 class="section-title">Binary caches</h2>
              </div>
              <Show
                when={data().caches.length > 0}
                fallback={
                  <EmptyState
                    heading="No binary caches configured"
                    message="Add Firn, Attic, or Nix HTTP caches to speed up builds and serve outputs."
                  />
                }
              >
                <div class="data-table-wrap">
                  <table class="data-table">
                    <thead>
                      <tr>
                        <th>Cache</th>
                        <th>Kind</th>
                        <th class="col-num">Priority</th>
                        <th>Origin</th>
                        <th>Public key</th>
                        <th>Main / PR staging</th>
                        <th>Write access</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={data().caches}>
                        {(cache) => (
                          <tr>
                            <td class="mono cell-primary col-nowrap">{cache.id}</td>
                            <td class="col-nowrap">{formatCacheKind(cache.kind)}</td>
                            <td class="col-num">{cache.priority}</td>
                            <td class="mono-wrap">
                              <span class="infra-inline-copy">
                                <span>{cache.origin}</span>
                                <CopyButton text={cache.origin} label="Copy" appearance="subtle" />
                              </span>
                            </td>
                            <td class="col-nowrap">
                              {cache.hasPublicKey ? (
                                <span>Configured</span>
                              ) : (
                                <span class="muted">None</span>
                              )}
                            </td>
                            <td class="mono-wrap">
                              <div>{cache.mainCache ?? "—"}</div>
                              <Show when={cache.prStagingCache}>
                                {(staging) => (
                                  <span class="cell-sub">
                                    PR staging: {staging()}{" "}
                                    {cache.allowPrStagingWrite ? "(write allowed)" : "(read-only)"}
                                  </span>
                                )}
                              </Show>
                            </td>
                            <td class="col-nowrap">
                              {cache.writeConfigured ? (
                                <span>Configured</span>
                              ) : (
                                <span class="muted">Read-only</span>
                              )}
                            </td>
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
                <h2 class="section-title">Resource ledger (auto-escalated derivations)</h2>
              </div>
              <Show
                when={data().resourceLedger.length > 0}
                fallback={
                  <EmptyState
                    heading="No escalated derivations"
                    message="Derivations that hit OOM, disk-full, or timeout failures are recorded here with higher minimum runner specs."
                  />
                }
              >
                <div class="data-table-wrap">
                  <table class="data-table">
                    <thead>
                      <tr>
                        <th>Project</th>
                        <th>Attribute</th>
                        <th>System</th>
                        <th class="col-num">Min RAM</th>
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
                            <td class="col-nowrap">
                              <A href={`/project/${encodeURIComponent(entry.projectSlug)}`}>
                                {entry.projectSlug}
                              </A>
                            </td>
                            <td class="mono-wrap cell-primary">{entry.attrPath}</td>
                            <td class="col-nowrap mono">{entry.system}</td>
                            <td class="col-num">{formatMemoryMb(entry.minMemoryMb)}</td>
                            <td class="col-num">{entry.minDiskGb} GiB</td>
                            <td class="col-num">{formatTimeoutSec(entry.minTimeoutSec)}</td>
                            <td class="col-nowrap">
                              <Show
                                when={entry.lastFailureKind}
                                fallback={<span class="muted">—</span>}
                              >
                                {(kind) => (
                                  <span class="status-badge" data-tone={getStatusMeta(kind()).tone}>
                                    {getStatusMeta(kind()).label}
                                  </span>
                                )}
                              </Show>
                            </td>
                            <td class="col-num">{entry.escalationCount}</td>
                            <td class="col-nowrap">{formatRelativeTime(entry.updatedAt)}</td>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </div>
              </Show>
            </section>
          </>
        )}
      </Show>
    </div>
  );
}
