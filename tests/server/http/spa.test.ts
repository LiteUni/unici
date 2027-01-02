import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../../../packages/server/src/app.ts";
import { loadServerConfig } from "../../../packages/server/src/config/config.ts";
import {
  createNodeSqliteDatabase,
  runMigrations,
} from "../../../packages/server/src/db/node-sqlite.ts";
import { upsertJobset, upsertProject } from "../../../packages/server/src/db/repository.ts";
import { spaContentSecurityPolicy } from "../../../packages/server/src/http/spa.ts";
import {
  createNodeStaticAssetLoader,
  resolveSafeStaticPath,
} from "../../../packages/server/src/runtimes/node.ts";

describe("SPA shell and static asset security", () => {
  it("serves SPA routes and 404 fallback with strict CSP and Vary: Accept while keeping API 404s JSON", async () => {
    const db = createNodeSqliteDatabase(":memory:");
    try {
      await runMigrations(db);
      const project = await upsertProject(db, {
        slug: "acme/spa",
        displayName: "SPA",
        forge: "github",
        repoUrl: "https://github.com/acme/spa",
      });
      await upsertJobset(db, { projectId: project.id, name: "main" });

      const customShell = '<!doctype html><html><body><div id="app-shell"></div></body></html>';
      const app = createApp({
        db,
        config: loadServerConfig({ UNICI_PUBLIC_BASE_URL: "https://ci.example.com" }),
        loadSpaHtml: () => customShell,
      });

      for (const path of ["/", "/projects", "/pipelines", "/infrastructure", "/settings"]) {
        const res = await app.request(path, { headers: { accept: "text/html" } });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/html");
        expect(res.headers.get("content-security-policy")).toBe(spaContentSecurityPolicy);
        expect(res.headers.get("vary")).toContain("Accept");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(await res.text()).toBe(customShell);
      }

      const rootJson = await app.request("/", { headers: { accept: "application/json" } });
      expect(rootJson.status).toBe(200);
      expect(rootJson.headers.get("content-type")).toContain("application/json");
      expect(rootJson.headers.get("vary")).toContain("Accept");

      const unknownHtml = await app.request("/nonexistent/page", {
        headers: { accept: "text/html" },
      });
      expect(unknownHtml.status).toBe(404);
      expect(unknownHtml.headers.get("content-type")).toContain("text/html");
      expect(unknownHtml.headers.get("content-security-policy")).toBe(spaContentSecurityPolicy);
      expect(unknownHtml.headers.get("vary")).toContain("Accept");
      expect(await unknownHtml.text()).toBe(customShell);

      for (const apiPath of ["/api/v1/ui/missing", "/xrpc/unknown.method", "/.well-known/nope"]) {
        const api404 = await app.request(apiPath, { headers: { accept: "text/html" } });
        expect(api404.status).toBe(404);
        expect(api404.headers.get("content-type")).toContain("application/json");
      }

      const privateHtml = await app.request("/project/acme%2Fmissing", {
        headers: { accept: "text/html" },
      });
      expect(privateHtml.status).toBe(404);
      expect(privateHtml.headers.get("vary")).toContain("Accept");
      expect(await privateHtml.text()).toBe(customShell);
    } finally {
      db.close();
    }
  });

  it("serves static files with safe MIME types, cache headers, and blocks traversal and symlink escapes", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "unici-static-"));
    const distDir = join(tempDir, "dist");
    const assetsDir = join(distDir, "assets");
    const secretFile = join(tempDir, "secret.txt");
    try {
      await mkdir(assetsDir, { recursive: true });
      await writeFile(join(distDir, "index.html"), "<!doctype html><html></html>");
      await writeFile(join(assetsDir, "app-123.js"), "export const ok = true;\n");
      await writeFile(join(assetsDir, "app-123.css"), "body { color: inherit; }\n");
      await writeFile(join(assetsDir, "icon-123.woff2"), new Uint8Array([0x77, 0x4f, 0x46, 0x32]));
      await writeFile(secretFile, "DO_NOT_SERVE");
      await symlink(secretFile, join(assetsDir, "escape.txt"));

      expect(resolveSafeStaticPath(distDir, "/assets/../secret.txt")).toBeNull();
      expect(resolveSafeStaticPath(distDir, "/assets/%2e%2e/secret.txt")).toBeNull();
      expect(resolveSafeStaticPath(distDir, "/assets/..\\secret.txt")).toBeNull();
      expect(resolveSafeStaticPath(distDir, "/assets/foo%00.js")).toBeNull();

      const loader = createNodeStaticAssetLoader(distDir);

      const jsResp = await loader.serveAsset(new Request("http://localhost/assets/app-123.js"));
      expect(jsResp?.status).toBe(200);
      expect(jsResp?.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
      expect(jsResp?.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(jsResp?.headers.get("x-content-type-options")).toBe("nosniff");

      const cssResp = await loader.serveAsset(new Request("http://localhost/assets/app-123.css"));
      expect(cssResp?.status).toBe(200);
      expect(cssResp?.headers.get("content-type")).toBe("text/css; charset=utf-8");

      const fontResp = await loader.serveAsset(
        new Request("http://localhost/assets/icon-123.woff2"),
      );
      expect(fontResp?.status).toBe(200);
      expect(fontResp?.headers.get("content-type")).toBe("font/woff2");

      const headResp = await loader.serveAsset(
        new Request("http://localhost/assets/app-123.js", { method: "HEAD" }),
      );
      expect(headResp?.status).toBe(200);
      expect(await headResp?.text()).toBe("");

      const rawTraversal = await loader.serveAsset(
        new Request("http://localhost/assets/safe.js"),
        "/assets/../secret.txt",
      );
      expect(rawTraversal?.status).toBe(400);

      const encodedTraversal = await loader.serveAsset(
        new Request("http://localhost/assets/safe.js"),
        "/assets/%2e%2e/secret.txt",
      );
      expect(encodedTraversal?.status).toBe(400);

      const symlinkResp = await loader.serveAsset(
        new Request("http://localhost/assets/escape.txt"),
      );
      expect(symlinkResp?.status).toBe(400);

      const missingAsset = await loader.serveAsset(
        new Request("http://localhost/assets/missing.js"),
      );
      expect(missingAsset?.status).toBe(404);
      expect(await loader.readText("/index.html")).toBe("<!doctype html><html></html>");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
