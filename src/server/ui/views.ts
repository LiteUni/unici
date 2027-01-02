import { decodeUtf8 } from "../../shared/encoding.ts";
import type {
  Attempt,
  AttemptStatus,
  Build,
  BuildStatus,
  EvalBinding,
  EvaluationStatus,
  FailureKind,
  Jobset,
  Project,
} from "../../shared/protocol.ts";
import {
  isFailingBuildStatus,
  isPassingBuildStatus,
  type EvalDiffEntry,
  type EvalDiffResult,
  type FlakeLockDiff,
  type JobsetEvalCounts,
} from "../facades/hydra/diff.ts";
import type {
  ActiveAttemptItem,
  BuildDetail,
  DashboardProjectRow,
  EvaluationDetail,
  EvaluationSummary,
  JobFilterParams,
  JobHistoryDetail,
  JobsetMatrix,
} from "../facades/hydra/queries.ts";
import { encodePathSegment, html, joinHtml, rawHtml, safeHref, type SafeHtml } from "./html.ts";
import { renderLayout, type BreadcrumbItem } from "./layout.ts";

export interface ViewConfig {
  instanceName: string;
  cssPath: string;
}

function formatTimestamp(ms: number | null): string {
  if (ms === null) {
    return "-";
  }
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19) + "Z";
}

function formatDuration(startMs: number, endMs: number | null): string {
  if (endMs === null) {
    return "In progress";
  }
  const totalSec = Math.max(0, Math.round((endMs - startMs) / 1000));
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return `${mins}m ${secs}s`;
  }
  const hours = Math.floor(mins / 60);
  return `${hours}h ${mins % 60}m`;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) {
    return "-";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function shortCommit(sha: string): string {
  return sha.length > 12 ? sha.slice(0, 12) : sha;
}

function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

function badgeClassForBuildStatus(status: BuildStatus): string {
  switch (status) {
    case "succeeded":
    case "cached":
      return "badge badge-ok";
    case "failed_build":
    case "dependency_failed":
    case "aborted_infra":
      return "badge badge-err";
    case "running":
    case "queued":
      return "badge badge-info";
    case "blocked":
      return "badge badge-warn";
    case "cancelled":
      return "badge badge-neutral";
  }
}

function labelForBuildStatus(status: BuildStatus): string {
  switch (status) {
    case "cached":
      return "Cached";
    case "succeeded":
      return "Succeeded";
    case "failed_build":
      return "Failed";
    case "dependency_failed":
      return "Dep failed";
    case "aborted_infra":
      return "Infra abort";
    case "cancelled":
      return "Cancelled";
    case "running":
      return "Running";
    case "queued":
      return "Queued";
    case "blocked":
      return "Blocked";
  }
}

function badgeClassForEvalStatus(status: EvaluationStatus): string {
  switch (status) {
    case "succeeded":
      return "badge badge-ok";
    case "failed":
      return "badge badge-err";
    case "running":
    case "pending":
      return "badge badge-info";
    case "cancelled":
      return "badge badge-neutral";
  }
}

function labelForEvalStatus(status: EvaluationStatus): string {
  switch (status) {
    case "pending":
      return "Pending";
    case "running":
      return "Running";
    case "succeeded":
      return "Succeeded";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}

function badgeClassForAttemptStatus(status: AttemptStatus): string {
  switch (status) {
    case "succeeded":
      return "badge badge-ok";
    case "build_error":
    case "infra_error":
      return "badge badge-err";
    case "dispatched":
    case "running":
      return "badge badge-info";
    case "cancelled":
      return "badge badge-neutral";
  }
}

function labelForAttemptStatus(status: AttemptStatus): string {
  switch (status) {
    case "dispatched":
      return "Dispatched";
    case "running":
      return "Running";
    case "succeeded":
      return "Succeeded";
    case "build_error":
      return "Build error";
    case "infra_error":
      return "Infra error";
    case "cancelled":
      return "Cancelled";
  }
}

function labelForFailureKind(kind: FailureKind): string {
  switch (kind) {
    case "runner_not_acquired":
      return "Runner not acquired";
    case "execution_timeout":
      return "Execution timeout";
    case "runner_lost":
      return "Runner lost";
    case "oom":
      return "Out of memory";
    case "enospc":
      return "Out of disk space";
    case "substituter_error":
      return "Substituter error";
    case "drv_failed":
      return "Derivation failed";
    case "dispatch_error":
      return "Dispatch error";
  }
}

function renderBuildStatusBadge(status: BuildStatus): SafeHtml {
  return html`<span class="${badgeClassForBuildStatus(status)}"
    >${labelForBuildStatus(status)}</span
  >`;
}

function renderEvalStatusBadge(status: EvaluationStatus): SafeHtml {
  return html`<span class="${badgeClassForEvalStatus(status)}"
    >${labelForEvalStatus(status)}</span
  >`;
}

function renderAttemptStatusBadge(status: AttemptStatus): SafeHtml {
  return html`<span class="${badgeClassForAttemptStatus(status)}"
    >${labelForAttemptStatus(status)}</span
  >`;
}

function projectHref(slug: string): string {
  return `/project/${encodePathSegment(slug)}`;
}

function jobsetHref(slug: string, jobsetName: string): string {
  return `/jobset/${encodePathSegment(slug)}/${encodePathSegment(jobsetName)}`;
}

function jobsetEvalsHref(slug: string, jobsetName: string): string {
  return `/jobset/${encodePathSegment(slug)}/${encodePathSegment(jobsetName)}/evals`;
}

function evalHref(evalId: string): string {
  return `/eval/${encodePathSegment(evalId)}`;
}

function buildHref(buildId: string): string {
  return `/build/${encodePathSegment(buildId)}`;
}

function jobHref(slug: string, jobsetName: string, attrPath: string, system?: string): string {
  const base = `/job/${encodePathSegment(slug)}/${encodePathSegment(jobsetName)}/${encodePathSegment(attrPath)}`;
  return system ? `${base}?system=${encodeURIComponent(system)}` : base;
}

function shellQuoteSingle(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isNonTerminalEvalStatus(status: EvaluationStatus): boolean {
  return status === "pending" || status === "running";
}

function isNonTerminalBuildStatus(status: BuildStatus): boolean {
  return status === "blocked" || status === "queued" || status === "running";
}

function hasActiveFilter(filter: JobFilterParams): boolean {
  return filter.q.length > 0 || filter.system.length > 0 || filter.status !== "all";
}

function safeGithubRepoSlug(repoFullName: string | null): string | null {
  if (!repoFullName) {
    return null;
  }
  const parts = repoFullName.split("/");
  if (parts.length !== 2) {
    return null;
  }
  const [owner, repo] = parts;
  if (!owner || !repo) {
    return null;
  }
  for (const part of [owner, repo]) {
    if (part === "." || part === "..") {
      return null;
    }
    for (let index = 0; index < part.length; index += 1) {
      const ch = part.charCodeAt(index);
      const isAlphaNum =
        (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
      if (!isAlphaNum && ch !== 45 && ch !== 46 && ch !== 95) {
        return null;
      }
    }
  }
  return `${owner}/${repo}`;
}

function matrixTileDescriptor(status: BuildStatus): { symbol: string; tileClass: string } {
  switch (status) {
    case "succeeded":
      return { symbol: "✓", tileClass: "matrix-tile matrix-tile-ok" };
    case "cached":
      return { symbol: "●", tileClass: "matrix-tile matrix-tile-cached" };
    case "failed_build":
    case "dependency_failed":
    case "aborted_infra":
      return { symbol: "✕", tileClass: "matrix-tile matrix-tile-err" };
    case "running":
    case "queued":
      return { symbol: "…", tileClass: "matrix-tile matrix-tile-info" };
    case "blocked":
      return { symbol: "…", tileClass: "matrix-tile matrix-tile-warn" };
    case "cancelled":
      return { symbol: "⊘", tileClass: "matrix-tile matrix-tile-neutral" };
  }
}

function renderFilterBar(options: {
  action: string;
  clearHref: string;
  hiddenFields?: readonly { name: string; value: string }[];
  filter: JobFilterParams;
  availableSystems: readonly string[];
  idPrefix: string;
}): SafeHtml {
  const systems = new Set(options.availableSystems);
  if (options.filter.system.length > 0) {
    systems.add(options.filter.system);
  }
  const sortedSystems = [...systems].toSorted((left, right) => left.localeCompare(right));
  const queryId = `${options.idPrefix}-q`;
  const systemId = `${options.idPrefix}-system`;
  const statusId = `${options.idPrefix}-status`;
  const statusOptions: readonly { value: JobFilterParams["status"]; label: string }[] = [
    { value: "all", label: "All" },
    { value: "failing", label: "Failing" },
    { value: "changed", label: "Changed" },
    { value: "uncached", label: "Uncached" },
  ];

  return html`
    <form class="filter-bar" method="get" action="${options.action}">
      ${joinHtml(
        (options.hiddenFields ?? []).map(
          (field) => html`<input type="hidden" name="${field.name}" value="${field.value}" />`,
        ),
      )}
      <div class="filter-field filter-field-grow">
        <label for="${queryId}">Job</label>
        <input
          id="${queryId}"
          class="filter-input"
          type="search"
          name="q"
          value="${options.filter.q}"
          placeholder="Substring of attrPath"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
        />
      </div>
      <div class="filter-field">
        <label for="${systemId}">System</label>
        <select id="${systemId}" class="filter-select" name="system">
          <option value="" ${options.filter.system.length === 0 ? rawHtml("selected") : null}>
            All systems
          </option>
          ${joinHtml(
            sortedSystems.map(
              (sys) =>
                html`<option
                  value="${sys}"
                  ${options.filter.system === sys ? rawHtml("selected") : null}
                >
                  ${sys}
                </option>`,
            ),
          )}
        </select>
      </div>
      <div class="filter-field">
        <label for="${statusId}">Status</label>
        <select id="${statusId}" class="filter-select" name="status">
          ${joinHtml(
            statusOptions.map(
              (opt) =>
                html`<option
                  value="${opt.value}"
                  ${options.filter.status === opt.value ? rawHtml("selected") : null}
                >
                  ${opt.label}
                </option>`,
            ),
          )}
        </select>
      </div>
      <div class="filter-actions">
        <button class="button-link" type="submit">Apply</button>
        ${hasActiveFilter(options.filter) ? html`<a class="button-link" href="${options.clearHref}">Clear</a>` : null}
      </div>
    </form>
  `;
}

function renderJobsetMatrixSection(
  project: Project,
  jobset: Jobset,
  matrix: JobsetMatrix,
  filter: JobFilterParams,
): SafeHtml {
  const baseHref = jobsetHref(project.slug, jobset.name);
  const filterActive = hasActiveFilter(filter);

  const headerCells = matrix.evaluations.map((evaluation) => {
    const shortSha = evaluation.commitSha.slice(0, 7);
    const evalLabel = labelForEvalStatus(evaluation.status);
    return html`
      <th class="matrix-eval-col" scope="col">
        <a
          class="matrix-eval-link"
          href="${evalHref(evaluation.id)}"
          title="Eval ${shortId(evaluation.id)} (${evaluation.commitSha}, #${evaluation.runSeq}) — ${evalLabel}"
        >
          <span class="mono">${shortSha}</span>
          <span class="matrix-eval-meta">#${evaluation.runSeq}</span>
        </a>
      </th>
    `;
  });

  const bodyRows = matrix.rows.map((row) => {
    const tiles = matrix.evaluations.map((evaluation) => {
      const cell = row.cellsByEvalId.get(evaluation.id);
      if (!cell) {
        return html`<td class="matrix-cell">
          <span class="matrix-tile matrix-tile-empty" aria-label="Not built">—</span>
        </td>`;
      }
      const { symbol, tileClass } = matrixTileDescriptor(cell.status);
      const label = labelForBuildStatus(cell.status);
      return html`<td class="matrix-cell">
        <a
          class="${tileClass}"
          href="${buildHref(cell.buildId)}"
          title="${row.attrPath} (${row.system}) — ${label}"
          aria-label="${row.attrPath} (${row.system}), eval #${evaluation.runSeq}: ${label}"
          ><span aria-hidden="true">${symbol}</span></a
        >
      </td>`;
    });

    return html`
      <tr>
        <th class="matrix-sticky-col matrix-job-cell" scope="row">
          <a
            class="matrix-job-link mono"
            href="${jobHref(project.slug, jobset.name, row.attrPath, row.system)}"
            title="${row.attrPath}"
            >${row.attrPath}</a
          >
          <span class="system-tag mono">${row.system}</span>
        </th>
        ${joinHtml(tiles)}
      </tr>
    `;
  });

  return html`
    <section class="section" aria-labelledby="jobset-matrix-heading">
      <div class="section-header">
        <h2 id="jobset-matrix-heading">Jobs matrix</h2>
        <a class="button-link button-link-sm" href="${baseHref}/shield">Badge SVG</a>
      </div>
      ${renderFilterBar({
        action: baseHref,
        clearHref: `${baseHref}?tab=jobs`,
        hiddenFields: [{ name: "tab", value: "jobs" }],
        filter,
        availableSystems: matrix.availableSystems,
        idPrefix: "matrix-filter",
      })}
      <p class="matrix-notice muted">
        Showing ${matrix.rows.length} of ${matrix.totalMatchedRows} jobs across latest
        ${matrix.evaluations.length}
        evaluations${
          matrix.truncated
            ? ` (limited to first ${matrix.rowLimit}; narrow filters to see more)`
            : ""
        }.
      </p>
      ${
        matrix.rows.length === 0
          ? html`<p class="muted">
              ${
                filterActive
                  ? "No jobs match the active filters."
                  : "No builds recorded in the latest evaluations yet."
              }
            </p>`
          : html`
              <div class="matrix-wrap">
                <table class="matrix-table">
                  <thead>
                    <tr>
                      <th class="matrix-sticky-col" scope="col">Job</th>
                      ${joinHtml(headerCells)}
                    </tr>
                  </thead>
                  <tbody>
                    ${joinHtml(bodyRows)}
                  </tbody>
                </table>
              </div>
              <p class="matrix-legend muted">
                <span class="matrix-legend-item"
                  ><span class="matrix-tile matrix-tile-ok matrix-tile-sm" aria-hidden="true"
                    >✓</span
                  >
                  Succeeded</span
                >
                <span class="matrix-legend-item"
                  ><span class="matrix-tile matrix-tile-cached matrix-tile-sm" aria-hidden="true"
                    >●</span
                  >
                  Cached</span
                >
                <span class="matrix-legend-item"
                  ><span class="matrix-tile matrix-tile-err matrix-tile-sm" aria-hidden="true"
                    >✕</span
                  >
                  Failed</span
                >
                <span class="matrix-legend-item"
                  ><span class="matrix-tile matrix-tile-info matrix-tile-sm" aria-hidden="true"
                    >…</span
                  >
                  Pending/running</span
                >
                <span class="matrix-legend-item"
                  ><span class="matrix-tile matrix-tile-neutral matrix-tile-sm" aria-hidden="true"
                    >⊘</span
                  >
                  Cancelled</span
                >
              </p>
            `
      }
    </section>
  `;
}

function renderEvaluationTable(rows: readonly EvaluationSummary[], showProject: boolean): SafeHtml {
  if (rows.length === 0) {
    return html`<p class="muted">No evaluations recorded yet.</p>`;
  }
  const bodyRows = rows.map(
    (entry) => html`
      <tr>
        <td class="cell-nowrap">
          <a class="mono" href="${evalHref(entry.evaluation.id)}"
            >${shortId(entry.evaluation.id)}</a
          >
        </td>
        ${
          showProject
            ? html`<td class="cell-nowrap">
                <a href="${projectHref(entry.projectSlug)}">${entry.projectSlug}</a>
                /
                <a href="${jobsetHref(entry.projectSlug, entry.jobsetName)}">${entry.jobsetName}</a>
              </td>`
            : null
        }
        <td class="cell-nowrap mono">${shortCommit(entry.evaluation.commitSha)}</td>
        <td class="cell-num">${entry.evaluation.runSeq}</td>
        <td class="cell-nowrap">
          ${renderEvalStatusBadge(entry.evaluation.status)}
          ${
            entry.evaluation.trustTier === "ephemeral_sandboxed"
              ? html` <span class="badge badge-warn">Sandboxed</span>`
              : null
          }
        </td>
        <td class="cell-num">${entry.buildCounts.succeeded + entry.buildCounts.cached}</td>
        <td class="cell-num">${entry.buildCounts.failed}</td>
        <td class="cell-num">
          ${entry.buildCounts.running + entry.buildCounts.queued + entry.buildCounts.blocked}
        </td>
        <td class="cell-nowrap mono muted">${formatTimestamp(entry.evaluation.startedAt)}</td>
        <td class="cell-nowrap mono muted">
          ${formatDuration(entry.evaluation.startedAt, entry.evaluation.finishedAt)}
        </td>
      </tr>
    `,
  );

  return html`
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Eval</th>
            ${showProject ? html`<th>Jobset</th>` : null}
            <th>Commit</th>
            <th>Run</th>
            <th>Status</th>
            <th>Passed</th>
            <th>Failed</th>
            <th>Pending</th>
            <th>Started</th>
            <th>Duration</th>
          </tr>
        </thead>
        <tbody>
          ${joinHtml(bodyRows)}
        </tbody>
      </table>
    </div>
  `;
}

export function renderDashboardView(
  config: ViewConfig,
  data: {
    projects: readonly DashboardProjectRow[];
    recentEvaluations: readonly EvaluationSummary[];
    activeAttempts: readonly ActiveAttemptItem[];
    totalJobsets: number;
  },
): string {
  const isEmpty = data.projects.length === 0;
  const projectRows = data.projects.map((row) => {
    const latest = row.latestEvaluation;
    return html`
      <tr>
        <td class="cell-nowrap">
          <a href="${projectHref(row.project.slug)}">${row.project.displayName}</a>
          <span class="muted mono"> (${row.project.slug})</span>
          ${!row.project.enabled ? html` <span class="badge badge-neutral">Disabled</span>` : null}
        </td>
        <td class="cell-nowrap">${row.project.forge}</td>
        <td class="cell-nowrap mono">${row.project.defaultBranch}</td>
        <td class="cell-num">${row.jobsetCount}</td>
        <td class="cell-nowrap">
          ${
            latest
              ? html`<a class="mono" href="${evalHref(latest.evaluation.id)}"
                    >${shortId(latest.evaluation.id)}</a
                  >
                  ${renderEvalStatusBadge(latest.evaluation.status)}`
              : html`<span class="muted">None</span>`
          }
        </td>
        <td class="cell-nowrap mono muted">
          ${latest ? formatTimestamp(latest.evaluation.startedAt) : "-"}
        </td>
      </tr>
    `;
  });

  const activeAttemptRows = data.activeAttempts.map(
    (item) => html`
      <tr>
        <td class="cell-path">
          <a href="${buildHref(item.attempt.buildId)}">${item.attrPath}</a>
        </td>
        <td class="cell-nowrap">
          <a href="${jobsetHref(item.projectSlug, item.jobsetName)}"
            >${item.projectSlug}/${item.jobsetName}</a
          >
        </td>
        <td class="cell-nowrap mono">
          #${item.attempt.attemptNo}
          ${item.attempt.attemptNo > 1 ? html` <span class="badge badge-warn">Fallback</span>` : null}
        </td>
        <td class="cell-nowrap">${renderAttemptStatusBadge(item.attempt.status)}</td>
        <td class="cell-nowrap mono">${item.attempt.providerId ?? "-"}</td>
        <td class="cell-nowrap mono muted">${item.attempt.runnerName ?? "-"}</td>
        <td class="cell-num">
          ${item.attempt.memoryMbHint !== null ? `${item.attempt.memoryMbHint} MB` : "-"}
        </td>
        <td class="cell-num">
          ${item.attempt.diskGbHint !== null ? `${item.attempt.diskGbHint} GB` : "-"}
        </td>
        <td class="cell-nowrap mono muted">${formatTimestamp(item.attempt.startedAt)}</td>
      </tr>
    `,
  );

  const body = isEmpty
    ? html`
        <div class="page-header">
          <h1>Dashboard</h1>
        </div>
        <section class="empty-state" aria-label="No projects">
          <h2>No projects configured yet</h2>
          <p class="muted">
            Connect a repository webhook or submit an evaluation plan to
            <code class="code-inline">/api/v1/ingest/plan</code> to populate projects, jobsets, and
            builds.
          </p>
        </section>
      `
    : html`
        <div class="page-header">
          <h1>Dashboard</h1>
          <ul class="summary-strip" aria-label="Instance overview">
            <li>
              <span class="summary-label">Projects</span
              ><span class="summary-count">${data.projects.length}</span>
            </li>
            <li>
              <span class="summary-label">Jobsets</span
              ><span class="summary-count">${data.totalJobsets}</span>
            </li>
            <li>
              <span class="summary-label">Recent evaluations</span
              ><span class="summary-count">${data.recentEvaluations.length}</span>
            </li>
            <li>
              <span class="summary-label">Active attempts</span
              ><span class="summary-count">${data.activeAttempts.length}</span>
            </li>
          </ul>
        </div>

        <section class="section" aria-labelledby="projects-heading">
          <div class="section-header">
            <h2 id="projects-heading">Projects</h2>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Project</th>
                  <th>Forge</th>
                  <th>Default branch</th>
                  <th>Jobsets</th>
                  <th>Latest evaluation</th>
                  <th>Last eval time</th>
                </tr>
              </thead>
              <tbody>
                ${joinHtml(projectRows)}
              </tbody>
            </table>
          </div>
        </section>

        ${
          data.activeAttempts.length > 0
            ? html`
                <section class="section" aria-labelledby="attempts-heading">
                  <div class="section-header">
                    <h2 id="attempts-heading">Active build attempts</h2>
                  </div>
                  <div class="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Attribute</th>
                          <th>Jobset</th>
                          <th>Attempt</th>
                          <th>Status</th>
                          <th>Provider</th>
                          <th>Runner</th>
                          <th>RAM hint</th>
                          <th>Disk hint</th>
                          <th>Started</th>
                        </tr>
                      </thead>
                      <tbody>
                        ${joinHtml(activeAttemptRows)}
                      </tbody>
                    </table>
                  </div>
                </section>
              `
            : null
        }

        <section class="section" aria-labelledby="evals-heading">
          <div class="section-header">
            <h2 id="evals-heading">Recent evaluations</h2>
          </div>
          ${renderEvaluationTable(data.recentEvaluations, true)}
        </section>
      `;

  return renderLayout({
    title: "Dashboard",
    instanceName: config.instanceName,
    cssPath: config.cssPath,
    body,
  });
}

export function renderProjectView(
  config: ViewConfig,
  project: Project,
  jobsets: readonly { jobset: Jobset; counts: JobsetEvalCounts }[],
  recentEvaluations: readonly EvaluationSummary[],
): string {
  const repoHref = safeHref(project.repoUrl);
  const jobsetRows = jobsets.map(
    ({ jobset, counts }) => html`
      <tr>
        <td class="cell-nowrap">
          <a href="${jobsetHref(project.slug, jobset.name)}">${jobset.name}</a>
          ${!jobset.enabled ? html` <span class="badge badge-neutral">Disabled</span>` : null}
          ${jobset.hidden ? html` <span class="badge badge-neutral">Hidden</span>` : null}
        </td>
        <td class="cell-nowrap mono">${jobset.branch ?? "-"}</td>
        <td class="cell-path muted">${jobset.flakeRef ?? "-"}</td>
        <td class="cell-num">${counts.evalCount}</td>
        <td class="cell-num">${counts.succeededCount}</td>
        <td class="cell-num">${counts.failedCount}</td>
        <td class="cell-num">${counts.scheduledCount}</td>
        <td class="cell-nowrap mono muted">${formatTimestamp(counts.lastCheckedAtMs)}</td>
      </tr>
    `,
  );

  const breadcrumbs: BreadcrumbItem[] = [
    { label: "Dashboard", href: "/" },
    { label: project.slug },
  ];

  const body = html`
    <div class="page-header">
      <div class="page-title-row">
        <h1>${project.displayName}</h1>
        ${!project.enabled ? html`<span class="badge badge-neutral">Disabled</span>` : null}
        ${project.visibility === "private" ? html`<span class="badge badge-neutral">Private</span>` : null}
      </div>
      ${project.description ? html`<p class="muted">${project.description}</p>` : null}
      <dl class="meta-list">
        <div class="meta-item">
          <dt>Slug</dt>
          <dd class="mono">${project.slug}</dd>
        </div>
        <div class="meta-item">
          <dt>Forge</dt>
          <dd>${project.forge}</dd>
        </div>
        <div class="meta-item">
          <dt>Default branch</dt>
          <dd class="mono">${project.defaultBranch}</dd>
        </div>
        <div class="meta-item">
          <dt>Repository</dt>
          <dd>
            ${repoHref ? html`<a href="${repoHref}">${project.repoUrl}</a>` : html`${project.repoUrl}`}
          </dd>
        </div>
      </dl>
    </div>

    <section class="section" aria-labelledby="jobsets-heading">
      <div class="section-header">
        <h2 id="jobsets-heading">Jobsets</h2>
      </div>
      ${
        jobsets.length === 0
          ? html`<p class="muted">No jobsets registered for this project.</p>`
          : html`
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Jobset</th>
                      <th>Branch</th>
                      <th>Flake ref</th>
                      <th>Evals</th>
                      <th>Succeeded</th>
                      <th>Failed</th>
                      <th>Scheduled</th>
                      <th>Last checked</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${joinHtml(jobsetRows)}
                  </tbody>
                </table>
              </div>
            `
      }
    </section>

    <section class="section" aria-labelledby="project-evals-heading">
      <div class="section-header">
        <h2 id="project-evals-heading">Recent evaluations</h2>
      </div>
      ${renderEvaluationTable(recentEvaluations, false)}
    </section>
  `;

  return renderLayout({
    title: project.slug,
    instanceName: config.instanceName,
    cssPath: config.cssPath,
    breadcrumbs,
    alternateJsonUrl: `${projectHref(project.slug)}?format=json`,
    body,
  });
}

export function renderJobsetView(
  config: ViewConfig,
  project: Project,
  jobset: Jobset,
  counts: JobsetEvalCounts,
  options: {
    activeTab: "jobs" | "evals";
    evaluations: readonly EvaluationSummary[];
    matrix: JobsetMatrix | null;
    filter: JobFilterParams;
  },
): string {
  const baseHref = jobsetHref(project.slug, jobset.name);
  const breadcrumbs: BreadcrumbItem[] = [
    { label: "Dashboard", href: "/" },
    { label: project.slug, href: projectHref(project.slug) },
    { label: jobset.name },
  ];

  const tabContent =
    options.activeTab === "jobs" && options.matrix !== null
      ? renderJobsetMatrixSection(project, jobset, options.matrix, options.filter)
      : html`
          <section class="section" aria-labelledby="jobset-evals-heading">
            <div class="section-header">
              <h2 id="jobset-evals-heading">Recent evaluations</h2>
              <a
                class="button-link button-link-sm"
                href="${jobsetEvalsHref(project.slug, jobset.name)}"
                >All evaluations</a
              >
            </div>
            ${renderEvaluationTable(options.evaluations, false)}
          </section>
        `;

  const body = html`
    <div class="page-header">
      <div class="page-title-row">
        <h1>${jobset.name}</h1>
        ${!jobset.enabled ? html`<span class="badge badge-neutral">Disabled</span>` : null}
        ${jobset.hidden ? html`<span class="badge badge-neutral">Hidden</span>` : null}
      </div>
      ${jobset.description ? html`<p class="muted">${jobset.description}</p>` : null}
      <dl class="meta-list">
        <div class="meta-item">
          <dt>Branch</dt>
          <dd class="mono">${jobset.branch ?? "-"}</dd>
        </div>
        <div class="meta-item">
          <dt>Flake ref</dt>
          <dd class="mono">${jobset.flakeRef ?? "-"}</dd>
        </div>
        <div class="meta-item">
          <dt>Check interval</dt>
          <dd class="num">${jobset.checkIntervalSec}s</dd>
        </div>
        <div class="meta-item">
          <dt>Shares / Keep</dt>
          <dd class="num">${jobset.schedulingShares} / ${jobset.keepNr}</dd>
        </div>
      </dl>
      <ul class="summary-strip" aria-label="Jobset counts">
        <li>
          <span class="summary-label">Evaluations</span
          ><span class="summary-count">${counts.evalCount}</span>
        </li>
        <li>
          <span class="summary-label">Succeeded</span
          ><span class="summary-count">${counts.succeededCount}</span>
        </li>
        <li>
          <span class="summary-label">Failed</span
          ><span class="summary-count">${counts.failedCount}</span>
        </li>
        <li>
          <span class="summary-label">Scheduled</span
          ><span class="summary-count">${counts.scheduledCount}</span>
        </li>
      </ul>
      <nav class="tabs" aria-label="Jobset views">
        <a
          class="tab"
          href="${baseHref}?tab=jobs"
          aria-current="${options.activeTab === "jobs" ? "page" : "false"}"
          >Jobs</a
        >
        <a
          class="tab"
          href="${baseHref}?tab=evals"
          aria-current="${options.activeTab === "evals" ? "page" : "false"}"
          >Evaluations</a
        >
      </nav>
    </div>

    ${tabContent}
  `;

  return renderLayout({
    title: `${project.slug}/${jobset.name}`,
    instanceName: config.instanceName,
    cssPath: config.cssPath,
    breadcrumbs,
    alternateJsonUrl: `${baseHref}?format=json`,
    body,
  });
}

export function renderJobsetEvalsView(
  config: ViewConfig,
  project: Project,
  jobset: Jobset,
  evaluations: readonly EvaluationSummary[],
  pagination: { limit: number; currentCursor: string | null; nextCursor: string | null },
): string {
  const basePath = jobsetEvalsHref(project.slug, jobset.name);
  const nextHref =
    pagination.nextCursor !== null
      ? `${basePath}?limit=${pagination.limit}&cursor=${encodeURIComponent(pagination.nextCursor)}`
      : null;
  const firstHref =
    pagination.currentCursor !== null ? `${basePath}?limit=${pagination.limit}` : null;
  const jsonHref =
    pagination.currentCursor !== null
      ? `${basePath}?format=json&limit=${pagination.limit}&cursor=${encodeURIComponent(pagination.currentCursor)}`
      : `${basePath}?format=json&limit=${pagination.limit}`;

  const breadcrumbs: BreadcrumbItem[] = [
    { label: "Dashboard", href: "/" },
    { label: project.slug, href: projectHref(project.slug) },
    { label: jobset.name, href: jobsetHref(project.slug, jobset.name) },
    { label: "Evaluations" },
  ];

  const body = html`
    <div class="page-header">
      <h1>Evaluations — ${jobset.name}</h1>
    </div>

    <section class="section" aria-label="Evaluation history">
      ${renderEvaluationTable(evaluations, false)}
      <nav class="pagination" aria-label="Pagination">
        <div>
          ${firstHref ? html`<a class="button-link" href="${firstHref}">Newest</a>` : html`<span></span>`}
        </div>
        <div>
          ${nextHref ? html`<a class="button-link" href="${nextHref}">Older</a>` : html`<span></span>`}
        </div>
      </nav>
    </section>
  `;

  return renderLayout({
    title: `Evaluations — ${project.slug}/${jobset.name}`,
    instanceName: config.instanceName,
    cssPath: config.cssPath,
    breadcrumbs,
    alternateJsonUrl: jsonHref,
    body,
  });
}

function renderDiffBuildTable(
  entries: readonly EvalDiffEntry[],
  attemptCountsByBuild: ReadonlyMap<string, number>,
): SafeHtml {
  const rows = entries.map(
    (entry) => html`
      <tr>
        <td class="cell-path">
          <a href="${buildHref(entry.build.id)}">${entry.build.attrPath}</a>
        </td>
        <td class="cell-nowrap mono">${entry.build.system}</td>
        <td class="cell-nowrap mono muted">${entry.build.nixName}</td>
        <td class="cell-nowrap">${renderBuildStatusBadge(entry.build.status)}</td>
        <td class="cell-nowrap">
          ${entry.previousStatus !== null ? renderBuildStatusBadge(entry.previousStatus) : html`<span class="muted">-</span>`}
        </td>
        <td class="cell-num">${entry.build.outputs.length}</td>
        <td class="cell-num">${attemptCountsByBuild.get(entry.build.id) ?? 0}</td>
        <td class="cell-nowrap mono muted">
          ${formatDuration(entry.build.createdAt, entry.build.finishedAt)}
        </td>
      </tr>
    `,
  );

  return html`
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Attribute</th>
            <th>System</th>
            <th>Nix name</th>
            <th>Status</th>
            <th>Previous</th>
            <th>Outputs</th>
            <th>Attempts</th>
            <th>Duration</th>
          </tr>
        </thead>
        <tbody>
          ${joinHtml(rows)}
        </tbody>
      </table>
    </div>
  `;
}

function renderPlainBuildTable(
  builds: readonly Build[],
  attemptCountsByBuild: ReadonlyMap<string, number>,
  linkToBuild: boolean,
): SafeHtml {
  const rows = builds.map(
    (build) => html`
      <tr>
        <td class="cell-path">
          ${linkToBuild ? html`<a href="${buildHref(build.id)}">${build.attrPath}</a>` : html`${build.attrPath}`}
        </td>
        <td class="cell-nowrap mono">${build.system}</td>
        <td class="cell-nowrap mono muted">${build.nixName}</td>
        <td class="cell-nowrap">${renderBuildStatusBadge(build.status)}</td>
        <td class="cell-num">${build.outputs.length}</td>
        <td class="cell-num">${attemptCountsByBuild.get(build.id) ?? 0}</td>
        <td class="cell-nowrap mono muted">${formatDuration(build.createdAt, build.finishedAt)}</td>
      </tr>
    `,
  );

  return html`
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Attribute</th>
            <th>System</th>
            <th>Nix name</th>
            <th>Status</th>
            <th>Outputs</th>
            <th>Attempts</th>
            <th>Duration</th>
          </tr>
        </thead>
        <tbody>
          ${joinHtml(rows)}
        </tbody>
      </table>
    </div>
  `;
}

function renderFlakeLockDiffSection(diff: FlakeLockDiff | null): SafeHtml {
  if (diff === null) {
    return html``;
  }
  const hasChanges = diff.added.length > 0 || diff.removed.length > 0 || diff.updated.length > 0;
  if (!hasChanges) {
    return html`
      <section class="section" aria-labelledby="lock-diff-heading">
        <div class="section-header">
          <h2 id="lock-diff-heading">flake.lock input changes</h2>
        </div>
        <p class="muted">No input revisions changed compared to the previous evaluation.</p>
      </section>
    `;
  }
  const rows: SafeHtml[] = [];
  for (const item of diff.updated) {
    rows.push(html`
      <tr>
        <td class="cell-nowrap mono">${item.name}</td>
        <td class="cell-nowrap"><span class="badge badge-info">Updated</span></td>
        <td class="cell-path muted">
          ${item.previous.rev ? shortCommit(item.previous.rev) : (item.previous.narHash ?? item.previous.uri ?? "-")}
        </td>
        <td class="cell-path">
          ${item.current.rev ? shortCommit(item.current.rev) : (item.current.narHash ?? item.current.uri ?? "-")}
        </td>
      </tr>
    `);
  }
  for (const item of diff.added) {
    rows.push(html`
      <tr>
        <td class="cell-nowrap mono">${item.name}</td>
        <td class="cell-nowrap"><span class="badge badge-ok">Added</span></td>
        <td class="cell-path muted">-</td>
        <td class="cell-path">
          ${item.rev ? shortCommit(item.rev) : (item.narHash ?? item.uri ?? "-")}
        </td>
      </tr>
    `);
  }
  for (const item of diff.removed) {
    rows.push(html`
      <tr>
        <td class="cell-nowrap mono">${item.name}</td>
        <td class="cell-nowrap"><span class="badge badge-err">Removed</span></td>
        <td class="cell-path muted">
          ${item.rev ? shortCommit(item.rev) : (item.narHash ?? item.uri ?? "-")}
        </td>
        <td class="cell-path">-</td>
      </tr>
    `);
  }
  return html`
    <section class="section" aria-labelledby="lock-diff-heading">
      <div class="section-header">
        <h2 id="lock-diff-heading">flake.lock input changes</h2>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Input</th>
              <th>Change</th>
              <th>Previous</th>
              <th>Current</th>
            </tr>
          </thead>
          <tbody>
            ${joinHtml(rows)}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function renderEvalBindingsMeta(bindings: readonly EvalBinding[]): SafeHtml {
  if (bindings.length === 0) {
    return html``;
  }
  const items: SafeHtml[] = [];
  for (const binding of bindings) {
    if (binding.platform === "github") {
      const repoSlug = safeGithubRepoSlug(binding.repoFullName);
      const repoHref = repoSlug ? safeHref(`https://github.com/${repoSlug}`) : null;
      const runHref =
        repoSlug && binding.workflowRunId
          ? safeHref(
              `https://github.com/${repoSlug}/actions/runs/${encodeURIComponent(binding.workflowRunId)}`,
            )
          : null;
      const prHref =
        repoSlug && binding.prNumber !== null
          ? safeHref(`https://github.com/${repoSlug}/pull/${binding.prNumber}`)
          : null;
      if (binding.repoFullName) {
        items.push(html`
          <div class="meta-item">
            <dt>GitHub repo</dt>
            <dd class="mono">
              ${repoHref ? html`<a href="${repoHref}">${binding.repoFullName}</a>` : binding.repoFullName}
            </dd>
          </div>
        `);
      }
      if (binding.workflowRunId) {
        items.push(html`
          <div class="meta-item">
            <dt>Workflow run</dt>
            <dd class="mono">
              ${runHref ? html`<a href="${runHref}">${binding.workflowRunId}</a>` : binding.workflowRunId}
            </dd>
          </div>
        `);
      }
      if (binding.prNumber !== null) {
        items.push(html`
          <div class="meta-item">
            <dt>Pull request</dt>
            <dd class="mono">
              ${prHref ? html`<a href="${prHref}">#${binding.prNumber}</a>` : `#${binding.prNumber}`}
            </dd>
          </div>
        `);
      }
    } else {
      const externalLink = safeHref(binding.externalRef);
      if (binding.repoDid) {
        items.push(html`
          <div class="meta-item meta-item-wide">
            <dt>Tangled repo DID</dt>
            <dd class="mono">${binding.repoDid}</dd>
          </div>
        `);
      }
      if (binding.pipelineId) {
        items.push(html`
          <div class="meta-item meta-item-wide">
            <dt>Tangled pipeline</dt>
            <dd class="mono">
              ${
                externalLink
                  ? html`<a href="${externalLink}">${binding.pipelineId}</a>`
                  : binding.pipelineId
              }
            </dd>
          </div>
        `);
      }
      if (binding.pullRkey) {
        items.push(html`
          <div class="meta-item">
            <dt>Tangled pull</dt>
            <dd class="mono">${binding.pullRkey}</dd>
          </div>
        `);
      }
    }
  }
  return joinHtml(items);
}

interface SystemBreakdown {
  system: string;
  total: number;
  passed: number;
  failed: number;
  pending: number;
}

function computeSystemBreakdowns(builds: readonly Build[]): SystemBreakdown[] {
  const bySystem = new Map<string, SystemBreakdown>();
  for (const build of builds) {
    let entry = bySystem.get(build.system);
    if (!entry) {
      entry = { system: build.system, total: 0, passed: 0, failed: 0, pending: 0 };
      bySystem.set(build.system, entry);
    }
    entry.total += 1;
    if (isPassingBuildStatus(build.status)) {
      entry.passed += 1;
    } else if (isFailingBuildStatus(build.status)) {
      entry.failed += 1;
    } else {
      entry.pending += 1;
    }
  }
  return [...bySystem.values()].toSorted((left, right) => left.system.localeCompare(right.system));
}

function matchesEvalBuildFilter(build: Build, filter: JobFilterParams): boolean {
  if (filter.q.length > 0 && !build.attrPath.toLowerCase().includes(filter.q.toLowerCase())) {
    return false;
  }
  if (filter.system.length > 0 && build.system !== filter.system) {
    return false;
  }
  if (filter.status === "uncached") {
    return !build.isCached && build.status !== "cached";
  }
  return true;
}

export function renderEvaluationView(
  config: ViewConfig,
  detail: EvaluationDetail,
  diff: EvalDiffResult,
  flakeLockDiff: FlakeLockDiff | null,
  filter: JobFilterParams = { q: "", system: "", status: "all" },
): string {
  const { evaluation, project, jobset, previousEvaluation, attemptCountsByBuild } = detail;
  const pageHref = evalHref(evaluation.id);
  const breadcrumbs: BreadcrumbItem[] = [
    { label: "Dashboard", href: "/" },
    { label: project.slug, href: projectHref(project.slug) },
    { label: jobset.name, href: jobsetHref(project.slug, jobset.name) },
    { label: `Eval ${shortId(evaluation.id)}` },
  ];

  const systems = computeSystemBreakdowns(detail.builds);
  const filterActive = hasActiveFilter(filter);
  const showFailingOnly = filter.status === "failing";
  const showChangedOnly = filter.status === "changed";

  const filteredNewlyFailing = diff.newlyFailing.filter((entry) =>
    matchesEvalBuildFilter(entry.build, filter),
  );
  const filteredStillFailing = showChangedOnly
    ? []
    : diff.stillFailing.filter((entry) => matchesEvalBuildFilter(entry.build, filter));
  const filteredNewlySucceeding = showFailingOnly
    ? []
    : diff.newlySucceeding.filter((entry) => matchesEvalBuildFilter(entry.build, filter));
  const filteredRunningQueued =
    showFailingOnly || showChangedOnly
      ? []
      : [...diff.running, ...diff.queued].filter((build) => matchesEvalBuildFilter(build, filter));
  const filteredBlocked =
    showFailingOnly || showChangedOnly
      ? []
      : diff.blocked.filter((build) => matchesEvalBuildFilter(build, filter));
  const filteredAdded = showFailingOnly
    ? []
    : diff.added.filter((build) => matchesEvalBuildFilter(build, filter));
  const filteredRemoved = showFailingOnly
    ? []
    : diff.removed.filter((build) => matchesEvalBuildFilter(build, filter));
  const filteredFirstEvalFailing =
    previousEvaluation === null && !showChangedOnly
      ? detail.builds.filter(
          (build) => isFailingBuildStatus(build.status) && matchesEvalBuildFilter(build, filter),
        )
      : [];
  const filteredSucceeded =
    showFailingOnly || showChangedOnly
      ? []
      : diff.succeeded.filter((build) => matchesEvalBuildFilter(build, filter));
  const filteredCached =
    showFailingOnly || showChangedOnly
      ? []
      : diff.cached.filter((build) => matchesEvalBuildFilter(build, filter));

  const visibleCount =
    filteredNewlyFailing.length +
    filteredStillFailing.length +
    filteredNewlySucceeding.length +
    filteredRunningQueued.length +
    filteredBlocked.length +
    filteredAdded.length +
    filteredRemoved.length +
    filteredFirstEvalFailing.length +
    filteredSucceeded.length +
    filteredCached.length;

  const hasBuildsOrDiff = detail.builds.length > 0 || diff.removed.length > 0;
  const autoRefreshSec = isNonTerminalEvalStatus(evaluation.status) ? 5 : undefined;

  const body = html`
    <div class="page-header">
      <div class="page-title-row">
        <h1>Evaluation <span class="mono">${shortId(evaluation.id)}</span></h1>
        ${renderEvalStatusBadge(evaluation.status)}
        ${
          evaluation.trustTier === "ephemeral_sandboxed"
            ? html`<span class="badge badge-warn">Sandboxed</span>`
            : null
        }
        ${autoRefreshSec !== undefined ? html`<span class="muted">Auto-refreshing every ${autoRefreshSec}s</span>` : null}
      </div>
      <dl class="meta-list">
        <div class="meta-item meta-item-wide">
          <dt>Commit</dt>
          <dd class="mono">${evaluation.commitSha}</dd>
        </div>
        <div class="meta-item">
          <dt>Run sequence</dt>
          <dd class="num">${evaluation.runSeq}</dd>
        </div>
        <div class="meta-item">
          <dt>Git ref</dt>
          <dd class="mono">${evaluation.gitRef ?? "-"}</dd>
        </div>
        <div class="meta-item">
          <dt>Previous evaluation</dt>
          <dd>
            ${
              previousEvaluation
                ? html`<a class="mono" href="${evalHref(previousEvaluation.id)}"
                    >${shortId(previousEvaluation.id)}</a
                  >`
                : html`<span class="muted">None</span>`
            }
          </dd>
        </div>
        <div class="meta-item">
          <dt>Started</dt>
          <dd class="mono">${formatTimestamp(evaluation.startedAt)}</dd>
        </div>
        <div class="meta-item">
          <dt>Duration</dt>
          <dd class="mono">${formatDuration(evaluation.startedAt, evaluation.finishedAt)}</dd>
        </div>
        ${renderEvalBindingsMeta(detail.bindings)}
      </dl>
      ${evaluation.evalError ? html`<div class="error-box" role="alert">${evaluation.evalError}</div>` : null}
      <ul class="summary-strip" aria-label="Evaluation build counts">
        <li>
          <span class="summary-label">Newly failing</span
          ><span class="summary-count">${diff.newlyFailing.length}</span>
        </li>
        <li>
          <span class="summary-label">Still failing</span
          ><span class="summary-count">${diff.stillFailing.length}</span>
        </li>
        <li>
          <span class="summary-label">Newly succeeding</span
          ><span class="summary-count">${diff.newlySucceeding.length}</span>
        </li>
        <li>
          <span class="summary-label">Succeeded</span
          ><span class="summary-count">${diff.succeeded.length}</span>
        </li>
        <li>
          <span class="summary-label">Cached</span
          ><span class="summary-count">${diff.cached.length}</span>
        </li>
        <li>
          <span class="summary-label">Running</span
          ><span class="summary-count">${diff.running.length}</span>
        </li>
        <li>
          <span class="summary-label">Queued</span
          ><span class="summary-count">${diff.queued.length}</span>
        </li>
        <li>
          <span class="summary-label">Blocked</span
          ><span class="summary-count">${diff.blocked.length}</span>
        </li>
      </ul>
      ${
        systems.length > 0
          ? html`
              <ul class="system-strip" aria-label="Per-system breakdown">
                ${joinHtml(
                  systems.map(
                    (sys) => html`
                      <li>
                        <a
                          class="pill"
                          href="${pageHref}?system=${encodeURIComponent(sys.system)}"
                          aria-current="${filter.system === sys.system ? "page" : "false"}"
                        >
                          <span class="mono">${sys.system}</span>
                          <span class="num"
                            >${sys.passed} ok / ${sys.failed} fail / ${sys.pending} pending</span
                          >
                        </a>
                      </li>
                    `,
                  ),
                )}
              </ul>
            `
          : null
      }
    </div>

    ${renderFlakeLockDiffSection(flakeLockDiff)}
    ${
      hasBuildsOrDiff
        ? html`
            <section class="section" aria-label="Filter evaluation builds">
              ${renderFilterBar({
                action: pageHref,
                clearHref: pageHref,
                filter,
                availableSystems: systems.map((sys) => sys.system),
                idPrefix: "eval-filter",
              })}
              ${
                filterActive
                  ? html`<p class="muted">
                      Showing ${visibleCount} matching entries across ${detail.builds.length}
                      builds.
                    </p>`
                  : null
              }
            </section>
          `
        : null
    }
    ${
      !hasBuildsOrDiff
        ? html`<p class="muted">No builds were planned for this evaluation.</p>`
        : visibleCount === 0
          ? html`<p class="muted">No builds match the active filters.</p>`
          : html`
              ${
                filteredNewlyFailing.length > 0
                  ? html`
                      <section class="section" aria-labelledby="newly-failing-heading">
                        <h2 id="newly-failing-heading">
                          Newly failing (${filteredNewlyFailing.length})
                        </h2>
                        ${renderDiffBuildTable(filteredNewlyFailing, attemptCountsByBuild)}
                      </section>
                    `
                  : null
              }
              ${
                filteredStillFailing.length > 0
                  ? html`
                      <section class="section" aria-labelledby="still-failing-heading">
                        <h2 id="still-failing-heading">
                          Still failing (${filteredStillFailing.length})
                        </h2>
                        ${renderDiffBuildTable(filteredStillFailing, attemptCountsByBuild)}
                      </section>
                    `
                  : null
              }
              ${
                filteredNewlySucceeding.length > 0
                  ? html`
                      <section class="section" aria-labelledby="newly-succeeding-heading">
                        <h2 id="newly-succeeding-heading">
                          Newly succeeding (${filteredNewlySucceeding.length})
                        </h2>
                        ${renderDiffBuildTable(filteredNewlySucceeding, attemptCountsByBuild)}
                      </section>
                    `
                  : null
              }
              ${
                filteredRunningQueued.length > 0
                  ? html`
                      <section class="section" aria-labelledby="in-progress-heading">
                        <h2 id="in-progress-heading">
                          Running and queued (${filteredRunningQueued.length})
                        </h2>
                        ${renderPlainBuildTable(filteredRunningQueued, attemptCountsByBuild, true)}
                      </section>
                    `
                  : null
              }
              ${
                filteredBlocked.length > 0
                  ? html`
                      <section class="section" aria-labelledby="blocked-heading">
                        <h2 id="blocked-heading">Blocked (${filteredBlocked.length})</h2>
                        ${renderPlainBuildTable(filteredBlocked, attemptCountsByBuild, true)}
                      </section>
                    `
                  : null
              }
              ${
                filteredAdded.length > 0
                  ? html`
                      <section class="section" aria-labelledby="added-heading">
                        <h2 id="added-heading">
                          Added since previous evaluation (${filteredAdded.length})
                        </h2>
                        ${renderPlainBuildTable(filteredAdded, attemptCountsByBuild, true)}
                      </section>
                    `
                  : null
              }
              ${
                filteredRemoved.length > 0
                  ? html`
                      <section class="section" aria-labelledby="removed-heading">
                        <h2 id="removed-heading">
                          Removed since previous evaluation (${filteredRemoved.length})
                        </h2>
                        ${renderPlainBuildTable(filteredRemoved, attemptCountsByBuild, false)}
                      </section>
                    `
                  : null
              }
              ${
                filteredFirstEvalFailing.length > 0
                  ? html`
                      <section class="section" aria-labelledby="failing-heading">
                        <h2 id="failing-heading">Failing</h2>
                        ${renderPlainBuildTable(filteredFirstEvalFailing, attemptCountsByBuild, true)}
                      </section>
                    `
                  : null
              }
              ${
                filteredSucceeded.length > 0
                  ? html`
                      <section class="section" aria-labelledby="succeeded-heading">
                        <h2 id="succeeded-heading">Succeeded (${filteredSucceeded.length})</h2>
                        ${renderPlainBuildTable(filteredSucceeded, attemptCountsByBuild, true)}
                      </section>
                    `
                  : null
              }
              ${
                filteredCached.length > 0
                  ? html`
                      <details class="disclosure section" ${filterActive ? rawHtml("open") : null}>
                        <summary>Cached (${filteredCached.length})</summary>
                        ${renderPlainBuildTable(filteredCached, attemptCountsByBuild, true)}
                      </details>
                    `
                  : null
              }
            `
    }
  `;

  return renderLayout({
    title: `Eval ${shortId(evaluation.id)} — ${project.slug}/${jobset.name}`,
    instanceName: config.instanceName,
    cssPath: config.cssPath,
    breadcrumbs,
    alternateJsonUrl: `${pageHref}?format=json`,
    autoRefreshSec,
    body,
  });
}

function renderAttemptTimelineItem(attempt: Attempt, isFallback: boolean): SafeHtml {
  const durationEnd = attempt.finishedAt ?? attempt.lastHeartbeatAt;
  return html`
    <li class="timeline-item">
      <div class="timeline-head">
        <span class="timeline-title">Attempt #${attempt.attemptNo}</span>
        ${renderAttemptStatusBadge(attempt.status)}
        ${isFallback ? html`<span class="badge badge-warn">Cross-cloud fallback</span>` : null}
        ${
          attempt.failureKind !== null
            ? html`<span class="badge badge-err">${labelForFailureKind(attempt.failureKind)}</span>`
            : null
        }
      </div>
      <div class="timeline-meta">
        <span>Provider: <span class="mono">${attempt.providerId ?? "-"}</span></span>
        <span>Runner: <span class="mono">${attempt.runnerName ?? "-"}</span></span>
        ${attempt.externalRunId ? html`<span>Run ID: <span class="mono">${attempt.externalRunId}</span></span>` : null}
        ${attempt.exitCode !== null ? html`<span>Exit code: <span class="mono">${attempt.exitCode}</span></span>` : null}
        <span
          >RAM hint:
          <span class="mono"
            >${attempt.memoryMbHint !== null ? `${attempt.memoryMbHint} MB` : "-"}</span
          ></span
        >
        <span
          >Disk hint:
          <span class="mono"
            >${attempt.diskGbHint !== null ? `${attempt.diskGbHint} GB` : "-"}</span
          ></span
        >
        <span>Started: <span class="mono">${formatTimestamp(attempt.startedAt)}</span></span>
        <span
          >Duration:
          <span class="mono">${formatDuration(attempt.startedAt, durationEnd)}</span></span
        >
        ${attempt.lastHeartbeatAt !== null ? html`<span>Last heartbeat: <span class="mono">${formatTimestamp(attempt.lastHeartbeatAt)}</span></span>` : null}
      </div>
      ${attempt.failureMessage ? html`<div class="error-box">${attempt.failureMessage}</div>` : null}
    </li>
  `;
}

export function renderBuildView(config: ViewConfig, detail: BuildDetail): string {
  const {
    build,
    evaluation,
    project,
    jobset,
    attempts,
    resourceLedger,
    logChunks,
    logsTruncated,
    logsExpanded,
  } = detail;
  const pageHref = buildHref(build.id);
  const autoRefreshSec = !logsExpanded && isNonTerminalBuildStatus(build.status) ? 5 : undefined;
  const breadcrumbs: BreadcrumbItem[] = [
    { label: "Dashboard", href: "/" },
    { label: project.slug, href: projectHref(project.slug) },
    { label: jobset.name, href: jobsetHref(project.slug, jobset.name) },
    { label: `Eval ${shortId(evaluation.id)}`, href: evalHref(evaluation.id) },
    { label: build.attrPath },
  ];

  const outputRows = build.outputs.map(
    (output) => html`
      <tr>
        <td class="cell-nowrap mono">${output.name}</td>
        <td class="cell-path">${output.outPath}</td>
        <td class="cell-path muted">${output.narHash ?? "-"}</td>
        <td class="cell-num">${formatBytes(output.narSize)}</td>
      </tr>
    `,
  );

  const reproCommands: string[] = [];
  if (evaluation.flakeRef) {
    reproCommands.push(`nix build ${shellQuoteSingle(`${evaluation.flakeRef}#${build.attrPath}`)}`);
  }
  reproCommands.push(`nix build ${shellQuoteSingle(`${build.drvPath}^*`)}`);
  for (const output of build.outputs) {
    reproCommands.push(`nix path-info -rsSh ${shellQuoteSingle(output.outPath)}`);
  }

  const attemptTimelineItems = attempts.map((attempt, index) => {
    const previous = index > 0 ? attempts[index - 1] : undefined;
    const switchedProvider =
      previous !== undefined &&
      previous.providerId !== null &&
      attempt.providerId !== null &&
      previous.providerId !== attempt.providerId;
    return renderAttemptTimelineItem(attempt, switchedProvider || attempt.attemptNo > 1);
  });

  const logLines = logChunks.map((chunk) => {
    const text = decodeUtf8(chunk.payload);
    const streamClass =
      chunk.stream === "stderr"
        ? "log-line log-stream-stderr"
        : chunk.stream === "system"
          ? "log-line log-stream-system"
          : "log-line";
    return html`<span class="${streamClass}">${text}</span>`;
  });

  const body = html`
    <div class="page-header">
      <div class="page-title-row">
        <h1 class="mono">${build.attrPath}</h1>
        ${renderBuildStatusBadge(build.status)}
        ${
          build.trustTier === "ephemeral_sandboxed"
            ? html`<span class="badge badge-warn">Sandboxed</span>`
            : null
        }
        ${autoRefreshSec !== undefined ? html`<span class="muted">Auto-refreshing every ${autoRefreshSec}s</span>` : null}
      </div>
      <dl class="meta-list">
        <div class="meta-item">
          <dt>Nix name</dt>
          <dd class="mono">${build.nixName}</dd>
        </div>
        <div class="meta-item">
          <dt>System</dt>
          <dd class="mono">${build.system}</dd>
        </div>
        <div class="meta-item">
          <dt>Priority</dt>
          <dd class="num">${build.priority}</dd>
        </div>
        <div class="meta-item">
          <dt>Started</dt>
          <dd class="mono">${formatTimestamp(attempts[0]?.startedAt ?? build.createdAt)}</dd>
        </div>
        <div class="meta-item">
          <dt>Duration</dt>
          <dd class="mono">
            ${formatDuration(attempts[0]?.startedAt ?? build.createdAt, build.finishedAt)}
          </dd>
        </div>
        <div class="meta-item meta-item-wide">
          <dt>Derivation path</dt>
          <dd class="mono">${build.drvPath}</dd>
        </div>
      </dl>
    </div>

    ${
      resourceLedger !== null
        ? html`
            <section class="section" aria-labelledby="ledger-heading">
              <h2 id="ledger-heading">Resource escalation minimums</h2>
              <dl class="meta-list">
                <div class="meta-item">
                  <dt>Min memory</dt>
                  <dd class="mono">${resourceLedger.minMemoryMb} MB</dd>
                </div>
                <div class="meta-item">
                  <dt>Min disk</dt>
                  <dd class="mono">${resourceLedger.minDiskGb} GB</dd>
                </div>
                <div class="meta-item">
                  <dt>Min timeout</dt>
                  <dd class="mono">${resourceLedger.minTimeoutSec}s</dd>
                </div>
                <div class="meta-item">
                  <dt>Escalations</dt>
                  <dd class="num">${resourceLedger.escalationCount}</dd>
                </div>
                ${
                  resourceLedger.lastFailureKind !== null
                    ? html`
                        <div class="meta-item">
                          <dt>Last failure kind</dt>
                          <dd>${labelForFailureKind(resourceLedger.lastFailureKind)}</dd>
                        </div>
                      `
                    : null
                }
              </dl>
            </section>
          `
        : null
    }

    <section class="section" aria-labelledby="outputs-heading">
      <div class="section-header">
        <h2 id="outputs-heading">Outputs &amp; Reproduction</h2>
        <a
          class="button-link button-link-sm"
          href="${jobHref(project.slug, jobset.name, build.attrPath, build.system)}"
          >Job history</a
        >
      </div>
      <pre class="code-block"><code>${reproCommands.join("\n")}</code></pre>
      ${
        build.outputs.length === 0
          ? html`<p class="muted">No outputs recorded for this build.</p>`
          : html`
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Store path</th>
                      <th>NAR hash</th>
                      <th>NAR size</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${joinHtml(outputRows)}
                  </tbody>
                </table>
              </div>
            `
      }
    </section>

    <section class="section" aria-labelledby="attempts-timeline-heading">
      <h2 id="attempts-timeline-heading">Attempts (${attempts.length})</h2>
      ${
        attempts.length === 0
          ? html`<p class="muted">No execution attempts recorded yet.</p>`
          : html`<ol class="timeline">
              ${joinHtml(attemptTimelineItems)}
            </ol>`
      }
    </section>

    ${
      build.dependsOnDrvPaths.length > 0
        ? html`
            <details class="disclosure section">
              <summary>Dependencies (${build.dependsOnDrvPaths.length})</summary>
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Derivation path</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${joinHtml(
                      build.dependsOnDrvPaths.map(
                        (dep) =>
                          html`<tr>
                            <td class="cell-path">${dep}</td>
                          </tr>`,
                      ),
                    )}
                  </tbody>
                </table>
              </div>
            </details>
          `
        : null
    }

    <section class="section" aria-labelledby="logs-heading">
      <div class="section-header">
        <h2 id="logs-heading">Build logs</h2>
        <div class="quick-links">
          ${
            logsTruncated && !logsExpanded
              ? html`<span class="muted">Showing first ${logChunks.length} chunks</span>
                  <a class="button-link button-link-sm" href="${pageHref}?logs=all"
                    >Show all logs</a
                  >`
              : logsTruncated && logsExpanded
                ? html`<span class="muted"
                    >Showing first ${logChunks.length} chunks (limit reached; open raw log for full
                    output)</span
                  >`
                : logsExpanded
                  ? html`<span class="muted">Showing all ${logChunks.length} chunks</span>`
                  : null
          }
          <a class="button-link button-link-sm" href="${pageHref}/log/raw">Raw log</a>
        </div>
      </div>
      ${
        logChunks.length === 0
          ? html`<p class="muted">No log chunks stored for this build.</p>`
          : html`<pre class="log-viewer">${joinHtml(logLines)}</pre>`
      }
    </section>
  `;

  return renderLayout({
    title: `${build.attrPath} — ${project.slug}/${jobset.name}`,
    instanceName: config.instanceName,
    cssPath: config.cssPath,
    breadcrumbs,
    alternateJsonUrl: `${pageHref}?format=json`,
    autoRefreshSec,
    body,
  });
}

export function renderJobHistoryView(
  config: ViewConfig,
  project: Project,
  jobset: Jobset,
  jobAttrPath: string,
  selectedSystem: string | undefined,
  detail: JobHistoryDetail,
): string {
  const baseHref = jobHref(project.slug, jobset.name, jobAttrPath);
  const currentHref = jobHref(project.slug, jobset.name, jobAttrPath, selectedSystem);
  const shieldHref = selectedSystem
    ? `${baseHref}/shield?system=${encodeURIComponent(selectedSystem)}`
    : `${baseHref}/shield`;
  const latestHref = selectedSystem
    ? `${baseHref}/latest?system=${encodeURIComponent(selectedSystem)}`
    : `${baseHref}/latest`;
  const latestFinishedHref = selectedSystem
    ? `${baseHref}/latest-finished?system=${encodeURIComponent(selectedSystem)}`
    : `${baseHref}/latest-finished`;

  const breadcrumbs: BreadcrumbItem[] = [
    { label: "Dashboard", href: "/" },
    { label: project.slug, href: projectHref(project.slug) },
    { label: jobset.name, href: jobsetHref(project.slug, jobset.name) },
    { label: jobAttrPath },
  ];

  const latest = detail.latest;
  const outputsSource = latest && latest.build.outputs.length > 0 ? latest : detail.latestFinished;
  const reproRef = latest?.evaluation.flakeRef ?? jobset.flakeRef;
  const reproCommand = reproRef
    ? `nix build ${shellQuoteSingle(`${reproRef}#${jobAttrPath}`)}`
    : latest
      ? `nix build ${shellQuoteSingle(`${latest.build.drvPath}^*`)}`
      : null;

  const historyRows = detail.history.map(
    (entry) => html`
      <tr>
        <td class="cell-nowrap">
          <a class="mono" href="${evalHref(entry.evaluation.id)}"
            >${shortId(entry.evaluation.id)}</a
          >
        </td>
        <td class="cell-nowrap mono">
          ${shortCommit(entry.evaluation.commitSha)} #${entry.evaluation.runSeq}
        </td>
        <td class="cell-nowrap mono">${entry.build.system}</td>
        <td class="cell-nowrap">
          <a class="mono" href="${buildHref(entry.build.id)}">${shortId(entry.build.id)}</a>
        </td>
        <td class="cell-nowrap">${renderBuildStatusBadge(entry.build.status)}</td>
        <td class="cell-nowrap">${entry.build.isCached ? "Yes" : "No"}</td>
        <td class="cell-num">${entry.attempts.length}</td>
        <td class="cell-nowrap mono muted">${formatTimestamp(entry.build.createdAt)}</td>
        <td class="cell-nowrap mono muted">
          ${formatDuration(entry.attempts[0]?.startedAt ?? entry.build.createdAt, entry.build.finishedAt)}
        </td>
      </tr>
    `,
  );

  const outputRows = (outputsSource?.build.outputs ?? []).map(
    (output) => html`
      <tr>
        <td class="cell-nowrap mono">${output.name}</td>
        <td class="cell-path">${output.outPath}</td>
        <td class="cell-path muted">${output.narHash ?? "-"}</td>
        <td class="cell-num">${formatBytes(output.narSize)}</td>
      </tr>
    `,
  );

  const body = html`
    <div class="page-header">
      <div class="page-title-row">
        <h1 class="mono">${jobAttrPath}</h1>
        ${latest ? renderBuildStatusBadge(latest.build.status) : html`<span class="badge badge-neutral">Unknown</span>`}
      </div>
      ${
        detail.availableSystems.length > 1
          ? html`
              <nav class="pill-group" aria-label="Filter by system">
                <a
                  class="pill"
                  href="${baseHref}"
                  aria-current="${selectedSystem === undefined ? "page" : "false"}"
                  >All systems</a
                >
                ${joinHtml(
                  detail.availableSystems.map(
                    (sys) => html`
                      <a
                        class="pill mono"
                        href="${jobHref(project.slug, jobset.name, jobAttrPath, sys)}"
                        aria-current="${selectedSystem === sys ? "page" : "false"}"
                        >${sys}</a
                      >
                    `,
                  ),
                )}
              </nav>
            `
          : null
      }
      <div class="quick-links">
        <a class="button-link button-link-sm" href="${latestHref}">Latest build</a>
        <a class="button-link button-link-sm" href="${latestFinishedHref}">Latest finished</a>
        ${
          latest
            ? html`<a
                class="button-link button-link-sm"
                href="${buildHref(latest.build.id)}/log/raw"
                >Raw log</a
              >`
            : null
        }
        <a class="button-link button-link-sm" href="${shieldHref}">Badge SVG</a>
        <img class="badge-preview" src="${shieldHref}" alt="${jobAttrPath} status badge" />
      </div>
    </div>

    ${
      reproCommand
        ? html`
            <section class="section" aria-labelledby="job-repro-heading">
              <h2 id="job-repro-heading">Reproduction</h2>
              <pre class="code-block"><code>${reproCommand}</code></pre>
            </section>
          `
        : null
    }
    ${
      outputsSource && outputsSource.build.outputs.length > 0
        ? html`
            <section class="section" aria-labelledby="job-outputs-heading">
              <h2 id="job-outputs-heading">Latest outputs</h2>
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Store path</th>
                      <th>NAR hash</th>
                      <th>NAR size</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${joinHtml(outputRows)}
                  </tbody>
                </table>
              </div>
            </section>
          `
        : null
    }

    <section class="section" aria-labelledby="job-history-heading">
      <h2 id="job-history-heading">Build history</h2>
      ${
        detail.history.length === 0
          ? html`<p class="muted">No builds match the selected system.</p>`
          : html`
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Eval</th>
                      <th>Commit</th>
                      <th>System</th>
                      <th>Build</th>
                      <th>Status</th>
                      <th>Cached</th>
                      <th>Attempts</th>
                      <th>Started</th>
                      <th>Duration</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${joinHtml(historyRows)}
                  </tbody>
                </table>
              </div>
            `
      }
    </section>
  `;

  return renderLayout({
    title: `${jobAttrPath} — ${project.slug}/${jobset.name}`,
    instanceName: config.instanceName,
    cssPath: config.cssPath,
    breadcrumbs,
    alternateJsonUrl: selectedSystem ? `${currentHref}&format=json` : `${currentHref}?format=json`,
    body,
  });
}

export function renderErrorView(
  config: ViewConfig,
  title: string,
  message: string,
  backHref = "/",
): string {
  const safeBack = safeHref(backHref) ?? "/";
  const body = html`
    <section class="empty-state" role="alert">
      <h1>${title}</h1>
      <p class="muted">${message}</p>
      <div>
        <a class="button-link" href="${safeBack}">Return to dashboard</a>
      </div>
    </section>
  `;
  return renderLayout({
    title,
    instanceName: config.instanceName,
    cssPath: config.cssPath,
    body,
  });
}
