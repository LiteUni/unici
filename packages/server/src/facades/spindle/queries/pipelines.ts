import type { Project } from "@unici/shared";
import type { SqlDatabase } from "../../../db/database.ts";
import { mapEvaluation, type EvaluationRow } from "../../../db/mappers.ts";
import {
  mapEvaluationToPipelineView,
  spindleTriggerManual,
  spindleTriggerPullRequest,
  spindleTriggerPush,
  type SpindlePipelineView,
} from "../mapping.ts";
import { listEvalBindingsBatch, listWorkflowViewsBatch } from "./batches.ts";
import { evaluationListSelectColumns } from "./records.ts";

const maxVisibilityScanPages = 5;

type PipelineQueryRow = EvaluationRow & {
  project_slug: string;
  repo_did: string | null;
  forge: Project["forge"];
  repo_url: string;
  visibility: Project["visibility"];
};

export interface PipelineCursor {
  createdAt: number;
  id: string;
}

export function encodePipelineCursor(createdAt: number, id: string): string {
  return `${createdAt}:${id}`;
}

export function decodePipelineCursor(raw: string): PipelineCursor | null {
  const colonIndex = raw.indexOf(":");
  if (colonIndex <= 0 || colonIndex === raw.length - 1) {
    return null;
  }
  const timestamp = Number(raw.slice(0, colonIndex));
  const id = raw.slice(colonIndex + 1);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || id.length === 0) {
    return null;
  }
  return { createdAt: timestamp, id };
}

function buildTriggerSqlCondition(triggers: readonly string[]): string | null {
  if (triggers.length === 0) {
    return null;
  }
  const pullCond =
    "EXISTS (SELECT 1 FROM eval_bindings b WHERE b.evaluation_id = e.id AND (b.pull_rkey IS NOT NULL OR b.pr_number IS NOT NULL OR b.external_ref LIKE 'pull_request:%'))";
  const manualCond =
    "EXISTS (SELECT 1 FROM eval_bindings b WHERE b.evaluation_id = e.id AND (b.external_ref = 'manual' OR b.external_ref LIKE 'manual:%'))";
  const tagCond = "(e.git_ref IS NOT NULL AND e.git_ref LIKE 'refs/tags/%')";
  const pushCond = `(NOT ${pullCond} AND NOT ${manualCond} AND NOT ${tagCond})`;
  const parts: string[] = [];
  for (const trigger of triggers) {
    if (trigger === "pull_request" || trigger === spindleTriggerPullRequest) {
      parts.push(pullCond);
    } else if (
      trigger === "manual" ||
      trigger === "workflow_dispatch" ||
      trigger === spindleTriggerManual
    ) {
      parts.push(manualCond);
    } else if (trigger === "tag") {
      parts.push(tagCond);
    } else if (trigger === "push" || trigger === spindleTriggerPush) {
      parts.push(pushCond);
    }
  }
  // An unrecognized trigger filter matches no pipelines
  return parts.length > 0 ? `(${parts.join(" OR ")})` : "0 = 1";
}

export interface LoadSpindlePipelinesParams {
  db: SqlDatabase;
  projectFilterId?: string | null;
  publicOnly?: boolean;
  commits?: readonly string[];
  triggers?: readonly string[];
  limit: number;
  cursor?: PipelineCursor | null;
  canViewRow?: (row: {
    project_slug: string;
    repo_did: string | null;
    forge: Project["forge"];
    visibility: Project["visibility"];
  }) => Promise<boolean>;
}

export interface LoadSpindlePipelinesResult {
  pipelines: SpindlePipelineView[];
  total: number;
  cursor?: string;
}

export async function loadSpindlePipelines(
  params: LoadSpindlePipelinesParams,
): Promise<LoadSpindlePipelinesResult> {
  const baseConditions: string[] = [];
  const baseParams: Array<string | number> = [];
  if (params.projectFilterId !== undefined && params.projectFilterId !== null) {
    baseConditions.push("e.project_id = ?");
    baseParams.push(params.projectFilterId);
  } else if (params.publicOnly) {
    baseConditions.push("p.visibility = 'public'");
  }
  if (params.commits && params.commits.length > 0) {
    baseConditions.push(`e.commit_sha IN (${params.commits.map(() => "?").join(", ")})`);
    baseParams.push(...params.commits);
  }
  const triggerCondition = buildTriggerSqlCondition(params.triggers ?? []);
  if (triggerCondition !== null) {
    baseConditions.push(triggerCondition);
  }
  const baseWhereClause = baseConditions.length > 0 ? `WHERE ${baseConditions.join(" AND ")}` : "";

  const fetchPage = async (cursor: PipelineCursor | null) => {
    const conditions = [...baseConditions];
    const queryParams = [...baseParams];
    if (cursor !== null) {
      conditions.push("(e.created_at < ? OR (e.created_at = ? AND e.id < ?))");
      queryParams.push(cursor.createdAt, cursor.createdAt, cursor.id);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    return params.db.all<PipelineQueryRow>(
      `SELECT ${evaluationListSelectColumns}, p.slug AS project_slug, p.repo_did AS repo_did, p.forge AS forge, p.repo_url AS repo_url, p.visibility AS visibility
       FROM evaluations e
       JOIN projects p ON p.id = e.project_id
       ${whereClause}
       ORDER BY e.created_at DESC, e.id DESC
       LIMIT ?`,
      [...queryParams, params.limit + 1],
    );
  };

  const visibleRows: PipelineQueryRow[] = [];
  let hasMore = false;
  let nextCursor: string | undefined;
  let total = 0;

  if (params.canViewRow) {
    let scanCursor = params.cursor ?? null;
    let exhausted = false;
    for (let page = 0; page < maxVisibilityScanPages; page += 1) {
      const rows = await fetchPage(scanCursor);
      if (rows.length === 0) {
        exhausted = true;
        break;
      }
      const rawHasMore = rows.length > params.limit;
      for (const row of rows) {
        if (!(await params.canViewRow(row))) {
          continue;
        }
        visibleRows.push(row);
        if (visibleRows.length > params.limit) {
          break;
        }
      }
      if (visibleRows.length > params.limit) {
        hasMore = true;
        break;
      }
      if (!rawHasMore) {
        exhausted = true;
        break;
      }
      const lastScannedRow = rows[rows.length - 1]!;
      scanCursor = { createdAt: lastScannedRow.created_at, id: lastScannedRow.id };
    }
    if (!hasMore && !exhausted && scanCursor !== null) {
      hasMore = true;
      nextCursor = encodePipelineCursor(scanCursor.createdAt, scanCursor.id);
    }
    const groupedCounts = await params.db.all<{
      project_slug: string;
      repo_did: string | null;
      forge: Project["forge"];
      visibility: Project["visibility"];
      cnt: number;
    }>(
      `SELECT p.slug AS project_slug, p.repo_did AS repo_did, p.forge AS forge, p.visibility AS visibility, COUNT(*) AS cnt
       FROM evaluations e
       JOIN projects p ON p.id = e.project_id
       ${baseWhereClause}
       GROUP BY e.project_id`,
      baseParams,
    );
    const allowedGroups = await Promise.all(
      groupedCounts.map((group) => params.canViewRow!(group)),
    );
    for (let i = 0; i < groupedCounts.length; i += 1) {
      if (allowedGroups[i]) {
        total += Number(groupedCounts[i]!.cnt);
      }
    }
  } else {
    const [rows, countRow] = await Promise.all([
      fetchPage(params.cursor ?? null),
      params.db.first<{ total: number }>(
        `SELECT COUNT(*) AS total
         FROM evaluations e
         JOIN projects p ON p.id = e.project_id
         ${baseWhereClause}`,
        baseParams,
      ),
    ]);
    visibleRows.push(...rows);
    hasMore = visibleRows.length > params.limit;
    total = Number(countRow?.total ?? 0);
  }

  const pageRows =
    visibleRows.length > params.limit ? visibleRows.slice(0, params.limit) : visibleRows;
  const evalIds = pageRows.map((row) => row.id);
  const [bindingsByEval, workflowsByEval] = await Promise.all([
    listEvalBindingsBatch(params.db, evalIds),
    listWorkflowViewsBatch(params.db, evalIds),
  ]);
  const pipelines = pageRows.map((row) =>
    mapEvaluationToPipelineView({
      evaluation: mapEvaluation(row),
      project: { slug: row.project_slug, repoDid: row.repo_did },
      bindings: bindingsByEval.get(row.id) ?? [],
      preCollapsedWorkflows: workflowsByEval.get(row.id) ?? [],
    }),
  );
  const lastRow = pageRows[pageRows.length - 1];
  const finalCursor =
    nextCursor ??
    (hasMore && lastRow ? encodePipelineCursor(lastRow.created_at, lastRow.id) : undefined);

  return {
    pipelines,
    total,
    ...(finalCursor !== undefined ? { cursor: finalCursor } : {}),
  };
}
