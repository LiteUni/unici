import { describe, expect, it } from "vitest";
import { loadServerConfig } from "../../../src/server/config/config.ts";
import { signGitHubWebhookPayload } from "../../../src/server/crypto/hmac.ts";
import { createNodeSqliteDatabase, runMigrations } from "../../../src/server/db/node-sqlite.ts";
import {
  addEvalBinding,
  findOrCreateEvaluation,
  upsertJobset,
  upsertProject,
} from "../../../src/server/db/repository.ts";
import {
  classifyWorkflowJobFailure,
  createGithubWebhookRoutes,
  mapRunnerLabelsToSystem,
} from "../../../src/server/ingest/github-webhook.ts";
import type { ComputeProvider } from "../../../src/server/providers/provider.ts";

describe("github webhook helpers", () => {
  it("classifies workflow_job infra failures deterministically", () => {
    expect(
      classifyWorkflowJobFailure({
        conclusion: "cancelled",
        runnerId: null,
        stepsCount: 0,
        annotations: [{ message: "The job was not acquired by Runner of type hosted" }],
      }),
    ).toBe("runner_not_acquired");

    expect(
      classifyWorkflowJobFailure({
        conclusion: "cancelled",
        runnerId: 42,
        stepsCount: 1,
        annotations: [{ message: "The job was not acquired by Runner of type hosted" }],
      }),
    ).toBeNull();

    expect(
      classifyWorkflowJobFailure({
        conclusion: "cancelled",
        runnerId: 7,
        stepsCount: 3,
        annotations: [{ message: "The job has exceeded the maximum execution time of 6h0m0s" }],
      }),
    ).toBe("execution_timeout");

    expect(
      classifyWorkflowJobFailure({
        conclusion: "failure",
        runnerId: 7,
        stepsCount: 2,
        annotations: [{ message: "The self-hosted runner lost communication with the server" }],
      }),
    ).toBe("runner_lost");

    expect(
      classifyWorkflowJobFailure({
        conclusion: "cancelled",
        runnerId: 7,
        stepsCount: 2,
        annotations: [{ message: "Canceled by user" }],
      }),
    ).toBeNull();
  });

  it("maps runner labels to Nix systems", () => {
    expect(mapRunnerLabelsToSystem(["macos-13"])).toBe("x86_64-darwin");
    expect(mapRunnerLabelsToSystem(["macos-15"])).toBe("aarch64-darwin");
    expect(mapRunnerLabelsToSystem(["ubuntu-24.04-arm"])).toBe("aarch64-linux");
    expect(mapRunnerLabelsToSystem(["ubuntu-latest"])).toBe("x86_64-linux");
    expect(mapRunnerLabelsToSystem(["windows-latest"])).toBeNull();
  });
});

describe("github webhook route", () => {
  it("verifies HMAC signature and dispatches fallback only for eligible non-superseded infra failures", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    await runMigrations(db);
    const project = await upsertProject(db, {
      slug: "acme/widgets",
      displayName: "Widgets",
      forge: "github",
      repoUrl: "https://github.com/acme/widgets",
    });
    const jobset = await upsertJobset(db, { projectId: project.id, name: "main", branch: "main" });
    const oldEval = await findOrCreateEvaluation(db, {
      projectId: project.id,
      jobsetId: jobset.id,
      commitSha: "old-sha",
      gitRef: "refs/heads/main",
    });
    await addEvalBinding(db, {
      evaluationId: oldEval.evaluation.id,
      platform: "github",
      prNumber: 9,
      repoFullName: "acme/widgets",
    });

    const dispatched: Array<{ system: string; trustTier: string }> = [];
    const provider: ComputeProvider = {
      id: "macos-cloud",
      kind: "circleci",
      trustTier: ["trusted_only", "ephemeral_sandboxed"],
      capabilities: {
        systems: ["aarch64-darwin"],
        maxMemoryMb: 16_384,
        maxDiskGb: 80,
        maxTimeoutSec: 3600,
        priority: 10,
      },
      async dispatch(req) {
        dispatched.push({ system: req.system, trustTier: req.trustTier });
        return { externalRunId: "cci-run-1" };
      },
      async cancel() {},
    };
    const config = loadServerConfig({
      UNICI_PUBLIC_BASE_URL: "https://ci.example.com",
      UNICI_GITHUB_WEBHOOK_SECRET: "wh-secret",
      UNICI_CLAIM_SECRET: "claim-secret",
    });
    let annotations = [{ message: "The job was not acquired by Runner of type hosted" }];
    const app = createGithubWebhookRoutes({
      db,
      config,
      providers: [provider],
      loadFallbackPolicy: async () => `
[fallback]
enabled = true
exclude_workflows = ["release"]
triggers = ["pull_request", "push"]
systems = ["aarch64-darwin"]
`,
      resolveTriggerContext: async () => ({ trigger: "pull_request", prNumber: 9, isForkPr: true }),
      fetchAnnotations: async () => annotations,
    });

    const postWebhook = async (
      event: string,
      bodyObj: unknown,
      overrideSig?: string,
      deliveryId?: string,
    ) => {
      const payload = JSON.stringify(bodyObj);
      const signature =
        overrideSig ?? (await signGitHubWebhookPayload({ payload, secret: "wh-secret" }));
      return app.request("/api/v1/webhooks/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": event,
          "x-hub-signature-256": signature,
          ...(deliveryId ? { "x-github-delivery": deliveryId } : {}),
        },
        body: payload,
      });
    };

    const badSig = await postWebhook("push", { ref: "refs/heads/main" }, "sha256=deadbeef");
    expect(badSig.status).toBe(401);

    const jobPayload = {
      action: "completed",
      repository: { full_name: "acme/widgets" },
      workflow_job: {
        id: 101,
        run_id: 202,
        workflow_name: "ci",
        name: "build-macos",
        head_branch: "main",
        head_sha: "new-sha",
        created_at: new Date(Date.now() + 10_000).toISOString(),
        conclusion: "cancelled",
        runner_id: null,
        labels: ["macos-15"],
        steps: [],
      },
    };

    // New commit newer than old-sha dispatches fallback in ephemeral_sandboxed tier
    const okResp = await postWebhook("workflow_job", jobPayload, undefined, "deliv-1");
    expect(okResp.status).toBe(200);
    const okData = (await okResp.json()) as {
      dispatched: boolean;
      failureKind: string;
      system: string;
    };
    expect(okData.dispatched).toBe(true);
    expect(okData.failureKind).toBe("runner_not_acquired");
    expect(okData.system).toBe("aarch64-darwin");
    expect(dispatched).toEqual([{ system: "aarch64-darwin", trustTier: "ephemeral_sandboxed" }]);

    // Duplicate X-GitHub-Delivery is skipped without redispatching
    const dupResp = await postWebhook("workflow_job", jobPayload, undefined, "deliv-1");
    expect(dupResp.status).toBe(200);
    expect(((await dupResp.json()) as { skipped: string }).skipped).toBe("duplicate delivery");
    expect(dispatched).toHaveLength(1);

    // Distinct delivery for the same already-running job does not double-dispatch
    const repeatJobResp = await postWebhook("workflow_job", jobPayload, undefined, "deliv-2");
    expect(repeatJobResp.status).toBe(200);
    expect(((await repeatJobResp.json()) as { dispatched: boolean }).dispatched).toBe(false);
    expect(dispatched).toHaveLength(1);

    // Oversized body is rejected with 413 before HMAC verification
    const smallLimitApp = createGithubWebhookRoutes({
      db,
      config,
      maxBodyBytes: 32,
    });
    const oversizedResp = await smallLimitApp.request("/api/v1/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "push",
        "x-hub-signature-256": "sha256=deadbeef",
      },
      body: "x".repeat(64),
    });
    expect(oversizedResp.status).toBe(413);

    // User cancellation is skipped
    annotations = [{ message: "Canceled by maintainer" }];
    const cancelResp = await postWebhook("workflow_job", {
      ...jobPayload,
      workflow_job: { ...jobPayload.workflow_job, id: 102, runner_id: 5, steps: [{}] },
    });
    const cancelData = (await cancelResp.json()) as { skipped: string };
    expect(cancelData.skipped).toBe("user-initiated cancellation");
    expect(dispatched).toHaveLength(1);
  });
});
