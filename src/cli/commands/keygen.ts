import { encodeBase64, encodeBase64Url } from "../../shared/encoding.ts";
import { generateEs256KeyPair } from "../../server/crypto/jwt.ts";

export interface KeygenOptions {
  hostname?: string;
}

export interface GeneratedIdentityBundle {
  privateKeyPem: string;
  privateKeyJwk: JsonWebKey;
  publicKeyJwk: JsonWebKey;
  publicKeyMultibase: string;
  didKey: string;
  didWeb: string | null;
  claimSecret: string;
}

function derToPem(label: string, bytes: Uint8Array): string {
  const encoded = encodeBase64(bytes);
  const lines: string[] = [];
  for (let offset = 0; offset < encoded.length; offset += 64) {
    lines.push(encoded.slice(offset, offset + 64));
  }
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
}

export async function runKeygenCommand(
  options: KeygenOptions = {},
): Promise<GeneratedIdentityBundle> {
  const pair = await generateEs256KeyPair();
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const claimSecretBytes = crypto.getRandomValues(new Uint8Array(32));

  return {
    privateKeyPem: derToPem("PRIVATE KEY", pkcs8),
    privateKeyJwk: pair.privateJwk,
    publicKeyJwk: pair.publicJwk,
    publicKeyMultibase: pair.publicKeyMultibase,
    didKey: pair.didKey,
    didWeb: options.hostname ? `did:web:${options.hostname}` : null,
    claimSecret: encodeBase64Url(claimSecretBytes),
  };
}
