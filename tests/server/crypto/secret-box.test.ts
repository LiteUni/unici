import { describe, expect, it } from "vitest";
import {
  decryptSpindleSecret,
  encryptSpindleSecret,
  resolveSpindleSecretMaster,
} from "../../../packages/server/src/crypto/secret-box.ts";

describe("spindle secret-box", () => {
  it("encrypts with unique 96-bit IVs and binds AAD to (repoDid, secretKey)", async () => {
    const masterSecret = resolveSpindleSecretMaster({
      spindle: {
        enabled: true,
        hostname: null,
        did: null,
        privateKeyJwk: "master-jwk-secret",
        admission: "open",
        allowedDids: [],
        adminDids: [],
        jetstreamUrl: "wss://index.tangled.network/subscribe",
        plcDirectoryUrl: "https://plc.directory",
      },
      claimSecret: "fallback-claim-secret",
    });
    expect(masterSecret).toBe("master-jwk-secret");
    expect(
      resolveSpindleSecretMaster({
        spindle: {
          enabled: true,
          hostname: null,
          did: null,
          privateKeyJwk: null,
          admission: "open",
          allowedDids: [],
          adminDids: [],
          jetstreamUrl: "wss://index.tangled.network/subscribe",
          plcDirectoryUrl: "https://plc.directory",
        },
        claimSecret: null,
      }),
    ).toBeNull();

    const sealed1 = await encryptSpindleSecret({
      masterSecret: masterSecret!,
      repoDid: "did:plc:repo1",
      secretKey: "TOKEN",
      plaintext: "super-secret-value",
    });
    const sealed2 = await encryptSpindleSecret({
      masterSecret: masterSecret!,
      repoDid: "did:plc:repo1",
      secretKey: "TOKEN",
      plaintext: "super-secret-value",
    });
    expect(sealed1.iv.byteLength).toBe(12);
    expect(sealed1.iv).not.toEqual(sealed2.iv);
    expect(sealed1.ciphertext).not.toEqual(sealed2.ciphertext);

    const decrypted = await decryptSpindleSecret({
      masterSecret: masterSecret!,
      repoDid: "did:plc:repo1",
      secretKey: "TOKEN",
      ciphertext: sealed1.ciphertext,
      iv: sealed1.iv,
    });
    expect(decrypted).toBe("super-secret-value");

    await expect(
      decryptSpindleSecret({
        masterSecret: masterSecret!,
        repoDid: "did:plc:other",
        secretKey: "TOKEN",
        ciphertext: sealed1.ciphertext,
        iv: sealed1.iv,
      }),
    ).rejects.toThrow();

    await expect(
      decryptSpindleSecret({
        masterSecret: masterSecret!,
        repoDid: "did:plc:repo1",
        secretKey: "OTHER_KEY",
        ciphertext: sealed1.ciphertext,
        iv: sealed1.iv,
      }),
    ).rejects.toThrow();
  });
});
