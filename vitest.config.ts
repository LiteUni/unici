import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const jwksServerKey = Symbol.for("unici.testJwksServer");

export default defineConfig(async () => {
  const migrationsPath = fileURLToPath(new URL("./migrations", import.meta.url));
  const publicPath = fileURLToPath(new URL("./packages/web/dist", import.meta.url));
  const migrations = await readD1Migrations(migrationsPath);

  const globalSlots = globalThis as Record<symbol, Server | undefined>;
  const previousServer = globalSlots[jwksServerKey];
  if (previousServer) {
    previousServer.close();
  }

  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicJwk = {
    ...publicKey.export({ format: "jwk" }),
    kid: "worker-test-kid",
    use: "sig",
    alg: "RS256",
  };
  const privateJwk = privateKey.export({ format: "jwk" });
  const jwksBody = JSON.stringify({ keys: [publicJwk] });
  const jwksServer = createServer((req, res) => {
    if (req.url === "/redirect/.well-known/jwks") {
      res.writeHead(302, { location: "/.well-known/jwks" });
      res.end();
      return;
    }
    if (req.url === "/.well-known/jwks") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(jwksBody);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => {
    jwksServer.listen(0, "127.0.0.1", () => resolve());
  });
  jwksServer.unref();
  globalSlots[jwksServerKey] = jwksServer;
  const port = (jwksServer.address() as AddressInfo).port;

  return {
    plugins: [
      cloudflareTest({
        config: true,
        miniflare: {
          assets: {
            directory: publicPath,
            binding: "ASSETS",
          },
          bindings: {
            TEST_MIGRATIONS: migrations,
            TEST_OIDC_ISSUER: `http://127.0.0.1:${port}`,
            TEST_OIDC_PRIVATE_JWK: JSON.stringify(privateJwk),
          },
        },
      }),
    ],
    test: {
      include: ["tests/worker/**/*.test.ts"],
    },
  };
});
