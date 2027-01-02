import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = process.cwd();

// Build forbidden tokens without contiguous literals so repo-wide searches stay clean
const forbiddenTerms: readonly string[] = [
  ["mz", "wing"].join(""),
  ["MZ", "WNET"].join(""),
  ["ci", ".service"].join(""),
  ["knot", ".service"].join(""),
  ["nix-cache", ".service"].join(""),
  ["nix", "-config"].join(""),
  ["nur", "-packages"].join(""),
  ["Populate", " CI ", "cache"].join(""),
  ["Edge", "One"].join(""),
  ["EO-", "Connecting-", "IP"].join(""),
];

const ignoredDirs = new Set([
  ".git",
  ".jj",
  ".devenv",
  ".cloudflare",
  ".vitest",
  "node_modules",
  "dist",
  "action/dist",
  "packages/web/dist",
]);

const scannedExtensions = new Set([
  ".ts",
  ".tsx",
  ".mjs",
  ".js",
  ".json",
  ".yml",
  ".yaml",
  ".nix",
  ".sql",
  ".css",
  ".html",
  ".md",
  ".toml",
]);

const constantCaseAllowlist = new Set([
  "DB",
  "LIBSQL_URL",
  "LIBSQL_AUTH_TOKEN",
  "LOG_STREAM",
  "ASSETS",
  "TEST_MIGRATIONS",
]);

interface Token {
  kind: "ident" | "punct";
  text: string;
  line: number;
}

function walkFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const relPath = relative(repoRoot, fullPath).replaceAll("\\", "/");
    if (ignoredDirs.has(entry) || ignoredDirs.has(relPath)) {
      continue;
    }
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      walkFiles(fullPath, out);
      continue;
    }
    const ext = extname(entry);
    if (scannedExtensions.has(ext) || entry === ".gitignore") {
      out.push(fullPath);
    }
  }
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

// Tokenize TypeScript declarations while skipping comments and string literals
function tokenizeDeclarations(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let line = 1;

  while (index < source.length) {
    const ch = source[index] ?? "";
    const next = source[index + 1] ?? "";
    if (ch === "\n") {
      line += 1;
      index += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      index += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") {
        index += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        if (source[index] === "\n") {
          line += 1;
        }
        index += 1;
      }
      index += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      index += 1;
      while (index < source.length) {
        const current = source[index] ?? "";
        if (current === "\n") {
          line += 1;
        }
        if (current === "\\") {
          index += 2;
          continue;
        }
        if (current === quote) {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    const code = source.charCodeAt(index);
    if (isIdentStart(code)) {
      const start = index;
      const startLine = line;
      index += 1;
      while (index < source.length && isIdentPart(source.charCodeAt(index))) {
        index += 1;
      }
      tokens.push({ kind: "ident", text: source.slice(start, index), line: startLine });
      continue;
    }
    tokens.push({ kind: "punct", text: ch, line });
    index += 1;
  }
  return tokens;
}

function isConstantCase(name: string): boolean {
  if (name.length < 2) {
    return false;
  }
  let hasUppercase = false;
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    const isUpper = code >= 65 && code <= 90;
    const isDigit = code >= 48 && code <= 57;
    const isUnderscore = code === 95;
    if (isUpper) {
      hasUppercase = true;
      continue;
    }
    if (!isDigit && !isUnderscore) {
      return false;
    }
  }
  return hasUppercase;
}

const declarationKeywords = new Set(["const", "let", "var", "function", "enum", "static"]);

function findConstantCaseDeclarations(filePath: string, sourceText: string): string[] {
  const tokens = tokenizeDeclarations(sourceText);
  const violations: string[] = [];

  for (let i = 0; i < tokens.length - 1; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== "ident" || !declarationKeywords.has(token.text)) {
      continue;
    }
    let next = tokens[i + 1];
    // Skip modifiers such as `static readonly FOO` or `function* FOO`
    if (
      token.text === "static" &&
      next?.kind === "ident" &&
      (next.text === "readonly" || next.text === "async")
    ) {
      next = tokens[i + 2];
    }
    if (token.text === "function" && next?.kind === "punct" && next.text === "*") {
      next = tokens[i + 2];
    }
    if (
      next?.kind === "ident" &&
      isConstantCase(next.text) &&
      !constantCaseAllowlist.has(next.text)
    ) {
      violations.push(`${relative(repoRoot, filePath)}:${next.line} ${next.text}`);
    }
  }

  return violations;
}

describe("repository hygiene", () => {
  it("contains zero personal or instance-specific references across tracked files", () => {
    const files: string[] = [];
    walkFiles(repoRoot, files);
    const hits: string[] = [];

    for (const filePath of files) {
      const relPath = relative(repoRoot, filePath).replaceAll("\\", "/");
      if (relPath === "pnpm-lock.yaml" || relPath === "devenv.lock") {
        continue;
      }
      const content = readFileSync(filePath, "utf8");
      const lower = content.toLowerCase();
      for (const term of forbiddenTerms) {
        if (lower.includes(term.toLowerCase())) {
          hits.push(`${relPath}: ${term}`);
        }
      }
    }

    expect(hits).toEqual([]);
  });

  it("uses lowerCamelCase instead of CONSTANT_CASE in workspace package identifiers", () => {
    const files: string[] = [];
    const packagesDir = join(repoRoot, "packages");
    for (const pkg of readdirSync(packagesDir)) {
      const srcDir = join(packagesDir, pkg, "src");
      if (statSync(srcDir).isDirectory()) {
        walkFiles(srcDir, files);
      }
    }
    const violations: string[] = [];

    for (const filePath of files) {
      if (!filePath.endsWith(".ts") && !filePath.endsWith(".tsx")) {
        continue;
      }
      const content = readFileSync(filePath, "utf8");
      violations.push(...findConstantCaseDeclarations(filePath, content));
    }

    expect(violations).toEqual([]);
  });

  it("contains zero GitHub Actions template expressions in node action manifests", () => {
    const files: string[] = [];
    walkFiles(repoRoot, files);
    const hits: string[] = [];

    for (const filePath of files) {
      const relPath = relative(repoRoot, filePath).replaceAll("\\", "/");
      const isActionManifest =
        relPath === "action.yml" ||
        relPath === "action.yaml" ||
        relPath.endsWith("/action.yml") ||
        relPath.endsWith("/action.yaml");
      if (!isActionManifest) {
        continue;
      }
      const content = readFileSync(filePath, "utf8");
      if (content.includes("${{")) {
        hits.push(relPath);
      }
    }

    expect(hits).toEqual([]);
  });

  it("avoids redirect error mode unsupported by default in Cloudflare Workers", () => {
    const files: string[] = [];
    walkFiles(join(repoRoot, "packages", "server", "src"), files);
    const hits: string[] = [];

    for (const filePath of files) {
      if (!filePath.endsWith(".ts")) {
        continue;
      }
      const content = readFileSync(filePath, "utf8");
      if (content.includes('redirect: "error"')) {
        hits.push(relative(repoRoot, filePath).replaceAll("\\", "/"));
      }
    }

    expect(hits).toEqual([]);
  });
});
