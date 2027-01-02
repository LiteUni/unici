import type { Hono } from "hono";
import { spindleAddSecretSchema, spindleRemoveSecretSchema } from "@unici/shared";
import { encryptSpindleSecret, resolveSpindleSecretMaster } from "../../../crypto/secret-box.ts";
import { deleteSpindleSecret } from "../../../db/repository.ts";
import { isCallerAuthorizedForRepo } from "../auth.ts";
import { parseJsonBody, type ResolvedRepo, type SpindleContext } from "../context.ts";
import { parseRepoIdentifier } from "../manifest.ts";
import {
  listSpindleSecretMetadata,
  maxSecretsPerRepo,
  upsertSpindleSecretWithLimit,
} from "../queries.ts";

export function registerSecretRoutes(app: Hono, ctx: SpindleContext): void {
  const { deps } = ctx;

  const authorizeSecretAccess = async (params: {
    callerDid: string;
    repoParam: string;
  }): Promise<
    | { ok: true; repo: ResolvedRepo }
    | { ok: false; status: 400 | 403 | 404; error: string; message: string }
  > => {
    if (!parseRepoIdentifier(params.repoParam)) {
      return {
        ok: false,
        status: 400,
        error: "InvalidRequest",
        message: "Invalid 'repo' identifier",
      };
    }
    const repo = await ctx.resolveRepoByParam(params.repoParam);
    if (!repo) {
      return {
        ok: false,
        status: 404,
        error: "RepoNotFound",
        message: "Repository is not indexed on this spindle",
      };
    }
    const allowed = isCallerAuthorizedForRepo({
      callerDid: params.callerDid,
      repoDid: repo.repoDid,
      ownerDid: repo.ownerDid,
      repoAdmitted: repo.repoAdmitted,
      adminDids: deps.adminDids,
      admission: deps.config.spindle.admission,
      allowedDids: deps.config.spindle.allowedDids,
      ownerOnly: true,
    });
    if (!allowed) {
      return {
        ok: false,
        status: 403,
        error: "Forbidden",
        message: "Caller is not authorized to manage secrets for this repository",
      };
    }
    return { ok: true, repo };
  };

  app.get("/xrpc/org.tangled.secret.listSecrets", async (c) => {
    const masterSecret = resolveSpindleSecretMaster(deps.config);
    if (!masterSecret) {
      return c.json(
        {
          error: "SecretsNotConfigured",
          message: "Spindle secret encryption key is not configured",
        },
        503,
      );
    }
    const auth = await ctx.authenticate(
      c.req.header("authorization"),
      "org.tangled.secret.listSecrets",
    );
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const repoParam = c.req.query("repo");
    if (!repoParam) {
      return c.json({ error: "InvalidRequest", message: "Missing 'repo' query parameter" }, 400);
    }
    const access = await authorizeSecretAccess({
      callerDid: auth.did,
      repoParam,
    });
    if (!access.ok) {
      return c.json({ error: access.error, message: access.message }, access.status);
    }
    const secrets = await listSpindleSecretMetadata(deps.db, access.repo.repoDid);
    return c.json({ secrets });
  });

  app.post("/xrpc/org.tangled.secret.addSecret", async (c) => {
    const masterSecret = resolveSpindleSecretMaster(deps.config);
    if (!masterSecret) {
      return c.json(
        {
          error: "SecretsNotConfigured",
          message: "Spindle secret encryption key is not configured",
        },
        503,
      );
    }
    const auth = await ctx.authenticate(
      c.req.header("authorization"),
      "org.tangled.secret.addSecret",
    );
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleAddSecretSchema);
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const access = await authorizeSecretAccess({
      callerDid: auth.did,
      repoParam: body.data.repo,
    });
    if (!access.ok) {
      return c.json({ error: access.error, message: access.message }, access.status);
    }
    const sealed = await encryptSpindleSecret({
      masterSecret,
      repoDid: access.repo.repoDid,
      secretKey: body.data.key,
      plaintext: body.data.value,
    });
    const stored = await upsertSpindleSecretWithLimit(deps.db, {
      repoDid: access.repo.repoDid,
      key: body.data.key,
      ciphertext: sealed.ciphertext,
      iv: sealed.iv,
      createdBy: auth.did,
    });
    if (!stored) {
      return c.json(
        {
          error: "LimitExceeded",
          message: `Repository secret limit reached (${maxSecretsPerRepo})`,
        },
        400,
      );
    }
    return c.json({ ok: true, key: body.data.key });
  });

  app.post("/xrpc/org.tangled.secret.removeSecret", async (c) => {
    const masterSecret = resolveSpindleSecretMaster(deps.config);
    if (!masterSecret) {
      return c.json(
        {
          error: "SecretsNotConfigured",
          message: "Spindle secret encryption key is not configured",
        },
        503,
      );
    }
    const auth = await ctx.authenticate(
      c.req.header("authorization"),
      "org.tangled.secret.removeSecret",
    );
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleRemoveSecretSchema);
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const access = await authorizeSecretAccess({
      callerDid: auth.did,
      repoParam: body.data.repo,
    });
    if (!access.ok) {
      return c.json({ error: access.error, message: access.message }, access.status);
    }
    const deleted = await deleteSpindleSecret(deps.db, access.repo.repoDid, body.data.key);
    return c.json({ ok: true, deleted });
  });
}
