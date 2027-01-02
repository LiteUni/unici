import type { Hono } from "hono";
import { spindleDeclareRepoSchema, type Project } from "@unici/shared";
import { upsertJobset, upsertProject } from "../../../db/repository.ts";
import {
  isCallerAuthorizedForRepo,
  isDidAllowedByAdmission,
  normalizeKnotDid,
  validateKnotHostOrDid,
} from "../auth.ts";
import {
  deriveKnotRepoUrl,
  parseJsonBody,
  type ResolvedRepo,
  type SpindleContext,
} from "../context.ts";
import { fetchKnotBranchHeadCommit, isHex40, parseRepoIdentifier } from "../manifest.ts";
import {
  buildTangledProjectSlug,
  buildWorkflowDefinitionView,
  spindleVirtualWorkflowName,
  spindleVirtualWorkflowPath,
  zeroCommitSha,
} from "../mapping.ts";
import { findLatestProjectCommitSha } from "../queries.ts";

export function registerRepoRoutes(app: Hono, ctx: SpindleContext): void {
  const { deps } = ctx;

  app.post("/xrpc/org.tangled.ci.declareRepo", async (c) => {
    const auth = await ctx.authenticate(
      c.req.header("authorization"),
      "org.tangled.ci.declareRepo",
    );
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleDeclareRepoSchema, {
      tangledKeys: ["repo"],
      legacyKeys: ["did", "name", "knot", "rkey", "defaultBranch", "secret"],
    });
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const declaration = body.data;
    const isAdmin = deps.adminDids?.includes(auth.did) ?? false;

    if ("repo" in declaration) {
      if (!parseRepoIdentifier(declaration.repo)) {
        return c.json({ error: "InvalidRequest", message: "Invalid 'repo' identifier" }, 400);
      }
      const repo = await ctx.resolveRepoByParam(declaration.repo);
      if (!repo || !repo.project) {
        return c.json(
          { error: "RepoNotFound", message: "Repository is not indexed on this spindle" },
          404,
        );
      }
      const allowed = isCallerAuthorizedForRepo({
        callerDid: auth.did,
        repoDid: repo.repoDid,
        ownerDid: repo.ownerDid,
        repoAdmitted: repo.repoAdmitted,
        adminDids: deps.adminDids,
        admission: deps.config.spindle.admission,
        allowedDids: deps.config.spindle.allowedDids,
        ownerOnly: true,
      });
      if (!allowed) {
        return c.json(
          { error: "Forbidden", message: "Only repository owner may declare repo" },
          403,
        );
      }
      await deps.onRepoDeclared?.({ declaration, project: repo.project, callerDid: auth.did });
      return c.json({ ok: true });
    }

    const validKnot = validateKnotHostOrDid(declaration.knot);
    if (!validKnot) {
      return c.json(
        { error: "InvalidRequest", message: "Field 'knot' must be a valid https host or DID" },
        400,
      );
    }
    if (auth.did !== declaration.did && !isAdmin) {
      return c.json({ error: "Forbidden", message: "Only repository owner may declare repo" }, 403);
    }
    if (
      !isAdmin &&
      !isDidAllowedByAdmission({
        did: auth.did,
        admission: deps.config.spindle.admission,
        allowedDids: deps.config.spindle.allowedDids,
      })
    ) {
      return c.json({ error: "Forbidden", message: "DID is not admitted on this spindle" }, 403);
    }

    const slug = buildTangledProjectSlug(declaration.did, declaration.name);
    const knotDid = normalizeKnotDid(validKnot);
    const project = await upsertProject(deps.db, {
      slug,
      displayName: declaration.name,
      forge: "tangled",
      repoUrl: deriveKnotRepoUrl(validKnot, declaration.did, declaration.name),
      defaultBranch: declaration.defaultBranch ?? "main",
      knotDid,
    });
    await upsertJobset(deps.db, {
      projectId: project.id,
      name: "default",
      branch: declaration.defaultBranch ?? "main",
    });
    ctx.declaredRepos.set(slug, {
      did: declaration.did,
      ownerDid: declaration.did,
      name: declaration.name,
      knot: validKnot,
      knotDid,
      defaultBranch: declaration.defaultBranch ?? "main",
      project,
    });
    await deps.onRepoDeclared?.({ declaration, project, callerDid: auth.did });
    return c.json({
      ok: true,
      projectId: project.id,
      slug: project.slug,
      did: declaration.did,
      name: declaration.name,
      knot: validKnot,
    });
  });

  const resolveWorkflowCommit = async (project: Project | null, repo: ResolvedRepo | null) => {
    if (project) {
      const latestCommit = await findLatestProjectCommitSha(deps.db, project.id);
      if (latestCommit && isHex40(latestCommit)) {
        return latestCommit;
      }
    }
    if (repo?.knot) {
      const branchCommit = await fetchKnotBranchHeadCommit({
        knot: repo.knot,
        repoDid: repo.repoDid,
        preferredBranch: project?.defaultBranch ?? repo.defaultBranch,
        fetchImpl: deps.fetchImpl,
      });
      if (branchCommit) {
        return branchCommit;
      }
    }
    return zeroCommitSha;
  };

  app.get("/xrpc/org.tangled.ci.listWorkflowDefinitions", async (c) => {
    const repoParam = c.req.query("repo");
    let resolvedProject: Project | null = null;
    let resolvedRepo: ResolvedRepo | null = null;
    if (repoParam !== undefined) {
      if (!parseRepoIdentifier(repoParam)) {
        return c.json({ error: "InvalidRequest", message: "Invalid 'repo' parameter" }, 400);
      }
      resolvedRepo = await ctx.resolveRepoByParam(repoParam);
      if (!resolvedRepo) {
        return c.json(
          { error: "RepoNotFound", message: "Repository is not indexed on this spindle" },
          404,
        );
      }
      resolvedProject = resolvedRepo.project ?? null;
      if (resolvedProject) {
        const access = await ctx.authorizePrivateProjectRead({
          project: resolvedProject,
          authorizationHeader: c.req.header("authorization"),
          lxm: "org.tangled.ci.listWorkflowDefinitions",
        });
        if (!access.ok) {
          return c.json({ error: access.error, message: access.message }, access.status);
        }
      }
    }
    const commit = await resolveWorkflowCommit(resolvedProject, resolvedRepo);
    return c.json({
      workflows: [buildWorkflowDefinitionView(commit)],
    });
  });

  app.get("/xrpc/org.tangled.ci.getWorkflowDefinition", async (c) => {
    const requested = c.req.query("workflow") ?? c.req.query("name") ?? c.req.query("path");
    if (!requested) {
      return c.json(
        { error: "InvalidRequest", message: "Missing 'workflow' query parameter" },
        400,
      );
    }
    if (requested !== spindleVirtualWorkflowName && requested !== spindleVirtualWorkflowPath) {
      return c.json({ error: "NotFound", message: `Unknown workflow: ${requested}` }, 404);
    }
    return c.json({
      workflow: buildWorkflowDefinitionView(zeroCommitSha),
    });
  });
}
