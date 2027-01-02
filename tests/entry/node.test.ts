import type { lookup as dnsLookup } from "node:dns";
import { describe, expect, it } from "vitest";
import { createSafeDidLookup } from "../../packages/server/src/runtimes/node.ts";

describe("createSafeDidLookup", () => {
  it("returns address array when options.all is true and single address otherwise", async () => {
    const fakeResolver = ((
      _host: string,
      _opts: unknown,
      cb: (
        err: NodeJS.ErrnoException | null,
        res: Array<{ address: string; family: number }>,
      ) => void,
    ) => {
      cb(null, [
        { address: "93.184.216.34", family: 4 },
        { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
      ]);
    }) as unknown as typeof dnsLookup;

    const safeLookup = createSafeDidLookup(fakeResolver);
    const allResult = await new Promise<unknown>((resolve, reject) => {
      safeLookup("example.com", { all: true }, (err, addr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(addr);
      });
    });
    expect(allResult).toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);

    const singleResult = await new Promise<{ address: unknown; family: number | undefined }>(
      (resolve, reject) => {
        safeLookup("example.com", {}, (err, addr, family) => {
          if (err) {
            reject(err);
            return;
          }
          resolve({ address: addr, family });
        });
      },
    );
    expect(singleResult).toEqual({ address: "93.184.216.34", family: 4 });
  });

  it("rejects if any resolved address is non-public", async () => {
    const fakeResolver = ((
      _host: string,
      _opts: unknown,
      cb: (
        err: NodeJS.ErrnoException | null,
        res: Array<{ address: string; family: number }>,
      ) => void,
    ) => {
      cb(null, [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ]);
    }) as unknown as typeof dnsLookup;

    const safeLookup = createSafeDidLookup(fakeResolver);
    await expect(
      new Promise((resolve, reject) => {
        safeLookup("evil.example", { all: true }, (err, addr) => {
          if (err) {
            reject(err);
            return;
          }
          resolve(addr);
        });
      }),
    ).rejects.toThrow("Blocked non-public address");
  });
});
