import { readFile, realpath, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const defaultStaticDir = resolve(
  fileURLToPath(new URL("../../../../../packages/web/dist", import.meta.url)),
);

const rootStaticFiles = new Set([
  "/favicon.ico",
  "/favicon.svg",
  "/favicon.png",
  "/robots.txt",
  "/manifest.webmanifest",
]);

const mimeTypeByExtension: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

export function isStaticAssetPath(pathname: string): boolean {
  return pathname.startsWith("/assets/") || rootStaticFiles.has(pathname);
}

export function hasEncodedTraversal(rawPathname: string): boolean {
  const lower = rawPathname.toLowerCase();
  return (
    rawPathname.includes("\0") ||
    rawPathname.includes("\\") ||
    lower.includes("%00") ||
    lower.includes("%5c") ||
    lower.includes("%2e") ||
    rawPathname.split("/").some((segment) => segment === "..")
  );
}

export function resolveSafeStaticPath(rootDir: string, rawPathname: string): string | null {
  if (!rawPathname.startsWith("/") || hasEncodedTraversal(rawPathname)) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  if (
    decoded.includes("\0") ||
    decoded.includes("\\") ||
    decoded.split("/").some((segment) => segment === "..")
  ) {
    return null;
  }
  const normalizedRoot = resolve(rootDir);
  const rootPrefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
  const candidate = resolve(normalizedRoot, decoded.slice(1));
  if (!candidate.startsWith(rootPrefix)) {
    return null;
  }
  return candidate;
}

export interface NodeStaticAssetLoader {
  readText(pathname: string): Promise<string | null>;
  serveAsset(request: Request, rawPathname?: string): Promise<Response | null>;
}

export function createNodeStaticAssetLoader(staticDir = defaultStaticDir): NodeStaticAssetLoader {
  const resolvedRoot = resolve(staticDir);
  let cachedRootReal: string | null | undefined;
  let cachedIndexHtml: string | null | undefined;

  const getRootReal = async (): Promise<string | null> => {
    if (cachedRootReal !== undefined) {
      return cachedRootReal;
    }
    try {
      cachedRootReal = await realpath(resolvedRoot);
    } catch {
      cachedRootReal = null;
    }
    return cachedRootReal;
  };

  const resolveExistingFile = async (rawPathname: string): Promise<string | null | "invalid"> => {
    const candidate = resolveSafeStaticPath(resolvedRoot, rawPathname);
    if (candidate === null) {
      return "invalid";
    }
    const rootReal = await getRootReal();
    if (rootReal === null) {
      return null;
    }
    const rootRealPrefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
    let fileReal: string;
    try {
      fileReal = await realpath(candidate);
    } catch {
      return null;
    }
    if (!fileReal.startsWith(rootRealPrefix)) {
      return "invalid";
    }
    const info = await stat(fileReal).catch(() => null);
    if (!info?.isFile()) {
      return null;
    }
    return fileReal;
  };

  const readText = async (pathname: string): Promise<string | null> => {
    if (pathname === "/index.html" && cachedIndexHtml !== undefined) {
      return cachedIndexHtml;
    }
    const filePath = await resolveExistingFile(pathname);
    if (!filePath || filePath === "invalid") {
      return null;
    }
    try {
      const content = await readFile(filePath, "utf8");
      if (pathname === "/index.html") {
        cachedIndexHtml = content;
      }
      return content;
    } catch {
      return null;
    }
  };

  const serveAsset = async (request: Request, rawPathname?: string): Promise<Response | null> => {
    const pathname = rawPathname ?? new URL(request.url).pathname;
    if (!isStaticAssetPath(pathname)) {
      return null;
    }
    const filePath = await resolveExistingFile(pathname);
    if (filePath === "invalid") {
      return new Response("Bad request", {
        status: 400,
        headers: { "X-Content-Type-Options": "nosniff" },
      });
    }
    if (filePath === null) {
      return pathname.startsWith("/assets/")
        ? new Response("Not found", {
            status: 404,
            headers: { "X-Content-Type-Options": "nosniff" },
          })
        : null;
    }
    const ext = extname(filePath).toLowerCase();
    const contentType = mimeTypeByExtension[ext] ?? "application/octet-stream";
    const cacheControl = pathname.startsWith("/assets/")
      ? "public, max-age=31536000, immutable"
      : ext === ".html"
        ? "no-cache"
        : "public, max-age=300";
    const body = request.method === "HEAD" ? null : await readFile(filePath);
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": cacheControl,
        "X-Content-Type-Options": "nosniff",
      },
    });
  };

  return { readText, serveAsset };
}
