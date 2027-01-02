import { describe, expect, it } from "vitest";
import {
  signClaimToken,
  signGitHubWebhookPayload,
  verifyClaimToken,
  verifyGitHubWebhookSignature,
} from "../../../packages/server/src/crypto/hmac.ts";

describe("hmac", () => {
  it("signs and verifies GitHub webhook signatures", async () => {
    const payload = JSON.stringify({
      action: "requested",
      repository: { full_name: "acme/widgets" },
    });
    const secret = "webhook-test-secret";
    const header = await signGitHubWebhookPayload({ payload, secret });

    expect(header.startsWith("sha256=")).toBe(true);
    expect(await verifyGitHubWebhookSignature({ payload, signatureHeader: header, secret })).toBe(
      true,
    );
    expect(
      await verifyGitHubWebhookSignature({
        payload: `${payload} `,
        signatureHeader: header,
        secret,
      }),
    ).toBe(false);
    expect(
      await verifyGitHubWebhookSignature({ payload, signatureHeader: "sha1=deadbeef", secret }),
    ).toBe(false);
    expect(
      await verifyGitHubWebhookSignature({ payload, signatureHeader: "sha256=zzzz", secret }),
    ).toBe(false);
  });

  it("signs and verifies stateless attempt claim tokens", async () => {
    const secret = "claim-test-secret";
    const nowSec = 1_700_000_000;
    const token = await signClaimToken({
      attemptId: "attempt-123",
      exp: nowSec + 300,
      secret,
    });

    expect(await verifyClaimToken({ token, secret, nowSec })).toEqual({
      valid: true,
      payload: { attemptId: "attempt-123", exp: nowSec + 300 },
    });
    expect(await verifyClaimToken({ token, secret: "wrong-secret", nowSec })).toEqual({
      valid: false,
      reason: "invalid_signature",
    });
    expect(await verifyClaimToken({ token, secret, nowSec: nowSec + 300 })).toEqual({
      valid: false,
      reason: "expired",
    });
    expect(await verifyClaimToken({ token: "not.a.valid.token", secret, nowSec })).toEqual({
      valid: false,
      reason: "malformed",
    });
  });
});
