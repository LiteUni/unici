const metadataHosts = new Set(["metadata.google.internal", "metadata"]);

function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (part.length === 0 || part.length > 3) {
      return null;
    }
    for (let i = 0; i < part.length; i += 1) {
      const code = part.charCodeAt(i);
      if (code < 48 || code > 57) {
        return null;
      }
    }
    const value = Number(part);
    if (value > 255) {
      return null;
    }
    octets.push(value);
  }
  return [octets[0] ?? 0, octets[1] ?? 0, octets[2] ?? 0, octets[3] ?? 0];
}

function isPrivateIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a >= 224) {
    return true;
  }
  return false;
}

function unwrapIpv6(hostname: string): string | null {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.slice(1, -1).toLowerCase();
  }
  if (hostname.includes(":")) {
    return hostname.toLowerCase();
  }
  return null;
}

function parseHexIpv4Pair(tail: string): [number, number, number, number] | null {
  const parts = tail.split(":");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  const high = Number.parseInt(parts[0], 16);
  const low = Number.parseInt(parts[1], 16);
  if (
    !Number.isInteger(high) ||
    !Number.isInteger(low) ||
    high < 0 ||
    high > 0xffff ||
    low < 0 ||
    low > 0xffff
  ) {
    return null;
  }
  return [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff];
}

function isPrivateIpv6(address: string): boolean {
  if (address === "::" || address === "::1" || address === "0:0:0:0:0:0:0:1") {
    return true;
  }
  if (address.startsWith("::ffff:")) {
    const tail = address.slice("::ffff:".length);
    const ipv4 = parseIpv4Octets(tail) ?? parseHexIpv4Pair(tail);
    if (ipv4) {
      return isPrivateIpv4(ipv4);
    }
  }
  if (address.startsWith("fc") || address.startsWith("fd")) {
    return true;
  }
  if (
    address.startsWith("fe8") ||
    address.startsWith("fe9") ||
    address.startsWith("fea") ||
    address.startsWith("feb")
  ) {
    return true;
  }
  return false;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "127.0.0.1") {
    return true;
  }
  const ipv6 = unwrapIpv6(lower);
  return ipv6 === "::1" || ipv6 === "0:0:0:0:0:0:0:1";
}

export function isDisallowedExternalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local")) {
    return true;
  }
  if (metadataHosts.has(lower)) {
    return true;
  }
  const ipv4 = parseIpv4Octets(lower);
  if (ipv4) {
    return isPrivateIpv4(ipv4);
  }
  const ipv6 = unwrapIpv6(lower);
  if (ipv6) {
    return isPrivateIpv6(ipv6);
  }
  return false;
}

export function normalizeExternalApiBaseUrl(
  raw: string,
  label: string,
  options?: { allowInsecureLocalhost?: boolean },
): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (error) {
    throw new Error(`${label} must be a valid URL`, { cause: error });
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`${label} must not contain embedded credentials`);
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(`${label} must not contain query parameters or fragments`);
  }
  const isHttps = parsed.protocol === "https:";
  const isAllowedLocalHttp =
    Boolean(options?.allowInsecureLocalhost) &&
    parsed.protocol === "http:" &&
    isLoopbackHostname(parsed.hostname);
  if (!isHttps && !isAllowedLocalHttp) {
    throw new Error(`${label} must use https://`);
  }
  if (!isAllowedLocalHttp && isDisallowedExternalHost(parsed.hostname)) {
    throw new Error(`${label} must not target a loopback or private host`);
  }
  const normalizedPath = parsed.pathname.endsWith("/")
    ? parsed.pathname.slice(0, -1)
    : parsed.pathname;
  return `${parsed.origin}${normalizedPath}`;
}

export function assertSafePathSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("%")
  ) {
    throw new Error(`${label} contains unsafe path characters`);
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error(`${label} contains control characters`);
    }
  }
  return encodeURIComponent(trimmed);
}

export function stripTrailingSlashes(value: string): string {
  let result = value;
  while (result.endsWith("/")) {
    result = result.slice(0, -1);
  }
  return result;
}

export function extractRepoFullNameFromUrl(repoUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(repoUrl);
  } catch {
    return null;
  }
  let trimmed = parsed.pathname;
  while (trimmed.startsWith("/")) {
    trimmed = trimmed.slice(1);
  }
  trimmed = stripTrailingSlashes(trimmed);
  const withoutGit = trimmed.endsWith(".git") ? trimmed.slice(0, -4) : trimmed;
  const parts = withoutGit.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  return `${parts[0]}/${parts[1]}`.toLowerCase();
}

export function assertSafeRepoSlug(slug: string, label: string): string {
  const parts = slug.split("/");
  if (parts.length < 2) {
    throw new Error(`${label} must contain at least owner/repo segments`);
  }
  return parts.map((segment) => assertSafePathSegment(segment, label)).join("/");
}
