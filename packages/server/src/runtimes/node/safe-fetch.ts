import { lookup as dnsLookup, type LookupOptions } from "node:dns";
import { request as httpsRequest } from "node:https";
import { isDisallowedExternalHost } from "../../http/url.ts";

export const maxPinnedFetchBytes = 256 * 1024;
export const maxGeneralFetchBytes = 4 * 1024 * 1024;
const pinnedFetchTimeoutMs = 5_000;

export interface SafeDidLookupEntry {
  address: string;
  family: number;
}

export function createSafeDidLookup(
  resolver: typeof dnsLookup = dnsLookup,
): (
  hostname: string,
  options: LookupOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | SafeDidLookupEntry[],
    family?: number,
  ) => void,
) => void {
  return (hostname, options, callback) => {
    const wantAll = options.all === true;
    const lookupOpts: LookupOptions & { all: true } = { ...options, all: true };
    resolver(hostname, lookupOpts, (error, addresses) => {
      if (error) {
        callback(error, wantAll ? [] : "", 4);
        return;
      }
      const list = Array.isArray(addresses) ? addresses : [];
      if (list.length === 0) {
        callback(new Error(`No DNS records found for ${hostname}`), wantAll ? [] : "", 4);
        return;
      }
      for (const entry of list) {
        if (isDisallowedExternalHost(entry.address)) {
          callback(new Error(`Blocked non-public address for ${hostname}`), wantAll ? [] : "", 4);
          return;
        }
      }
      if (wantAll) {
        callback(
          null,
          list.map((entry) => ({ address: entry.address, family: entry.family })),
        );
        return;
      }
      const chosen = list[0]!;
      callback(null, chosen.address, chosen.family);
    });
  };
}

// Validate resolved IPs inside the socket lookup callback to prevent TOCTOU DNS-rebinding SSRF
export function createSafeHttpsFetch(maxResponseBytes = maxPinnedFetchBytes): typeof fetch {
  const safeLookup = createSafeDidLookup();
  return async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") {
      throw new Error(`Outbound fetch must use https: ${parsed.protocol}`);
    }
    return new Promise<Response>((resolveResponse, rejectResponse) => {
      const headers: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => {
          headers[key] = value;
        });
      }
      const req = httpsRequest(
        parsed,
        {
          method: init?.method ?? "GET",
          headers,
          timeout: pinnedFetchTimeoutMs,
          lookup: safeLookup as NonNullable<Parameters<typeof httpsRequest>[1]>["lookup"],
        },
        (res) => {
          const status = res.statusCode ?? 502;
          if (status >= 300 && status < 400) {
            res.resume();
            if (init?.redirect === "manual") {
              const redirectHeaders = new Headers();
              for (const [key, value] of Object.entries(res.headers)) {
                if (Array.isArray(value)) {
                  for (const item of value) {
                    redirectHeaders.append(key, item);
                  }
                } else if (typeof value === "string") {
                  redirectHeaders.set(key, value);
                }
              }
              resolveResponse(new Response(null, { status, headers: redirectHeaders }));
              return;
            }
            rejectResponse(new Error(`Outbound fetch redirect blocked: HTTP ${status}`));
            return;
          }
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on("data", (chunk: Buffer) => {
            totalBytes += chunk.byteLength;
            if (totalBytes > maxResponseBytes) {
              req.destroy(new Error(`Outbound response exceeds ${maxResponseBytes} bytes`));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            const responseHeaders = new Headers();
            for (const [key, value] of Object.entries(res.headers)) {
              if (Array.isArray(value)) {
                for (const item of value) {
                  responseHeaders.append(key, item);
                }
              } else if (typeof value === "string") {
                responseHeaders.set(key, value);
              }
            }
            resolveResponse(
              new Response(Buffer.concat(chunks), {
                status,
                headers: responseHeaders,
              }),
            );
          });
          res.on("error", rejectResponse);
        },
      );
      if (init?.signal) {
        if (init.signal.aborted) {
          req.destroy(new Error("Outbound fetch aborted"));
          return;
        }
        init.signal.addEventListener(
          "abort",
          () => req.destroy(new Error("Outbound fetch aborted")),
          { once: true },
        );
      }
      req.on("timeout", () => req.destroy(new Error("Outbound fetch timed out")));
      req.on("error", rejectResponse);
      const body = init?.body;
      if (typeof body === "string") {
        req.write(body);
      } else if (body instanceof ArrayBuffer) {
        req.write(new Uint8Array(body));
      } else if (ArrayBuffer.isView(body)) {
        req.write(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
      }
      req.end();
    });
  };
}
