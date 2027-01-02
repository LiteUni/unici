import { describe, expect, it } from "vitest";
import {
  decodeAtprotoEventFrame,
  decodeDagCbor,
  encodeAtprotoEventFrame,
  encodeDagCbor,
} from "../../../packages/server/src/crypto/cbor.ts";
import { encodeHex } from "../../../packages/shared/src/encoding/encoding.ts";

describe("DAG-CBOR codec", () => {
  it("sorts map keys by UTF-8 byte length then lexicographical order", () => {
    const encoded = encodeDagCbor({
      zz: 1,
      b: 2,
      a: 3,
      é: 4, // 2 UTF-8 bytes (0xc3 0xa9), sorts after 1-byte keys and before "zz" (0x7a 0x7a)
      aaa: 5,
    });
    const decoded = decodeDagCbor(encoded) as Record<string, number>;
    expect(Object.keys(decoded)).toEqual(["a", "b", "zz", "é", "aaa"]);
    expect(decoded).toEqual({ a: 3, b: 2, zz: 1, é: 4, aaa: 5 });

    // Confirm canonical integer encoding for op: 1 and op: -1
    expect(encodeHex(encodeDagCbor(1))).toBe("01");
    expect(encodeHex(encodeDagCbor(-1))).toBe("20");
  });

  it("round-trips ATProto event stream control, data, and error frames", () => {
    const controlBytes = encodeAtprotoEventFrame(
      { op: 1, t: "#control" },
      {
        workflow: "packages.x86_64-linux.app",
        step: 1,
        status: "end",
        kind: "user",
        outcome: "success",
        time: "2027-01-01T00:00:00.000Z",
      },
    );
    expect(decodeAtprotoEventFrame(controlBytes)).toEqual({
      header: { op: 1, t: "#control" },
      body: {
        workflow: "packages.x86_64-linux.app",
        step: 1,
        status: "end",
        kind: "user",
        outcome: "success",
        time: "2027-01-01T00:00:00.000Z",
      },
    });

    const dataBytes = encodeAtprotoEventFrame(
      { op: 1, t: "#data" },
      { workflow: "nix-flake", step: 0, content: "hello\n", time: "2027-01-01T00:00:01.000Z" },
    );
    expect(decodeAtprotoEventFrame(dataBytes)).toEqual({
      header: { op: 1, t: "#data" },
      body: {
        workflow: "nix-flake",
        step: 0,
        content: "hello\n",
        time: "2027-01-01T00:00:01.000Z",
      },
    });

    const errorBytes = encodeAtprotoEventFrame(
      { op: -1 },
      { error: "StreamError", message: "boom" },
    );
    expect(decodeAtprotoEventFrame(errorBytes)).toEqual({
      header: { op: -1 },
      body: { error: "StreamError", message: "boom" },
    });
  });

  it("enforces bounded depth/length/items, canonical integers, and rejects trailing bytes or __proto__", () => {
    // Non-canonical uint8 encoding for value 1 (0x18 0x01 instead of 0x01)
    expect(() => decodeDagCbor(new Uint8Array([0x18, 0x01]))).toThrow("Non-canonical");
    // Indefinite-length array (0x9f ... 0xff)
    expect(() => decodeDagCbor(new Uint8Array([0x9f, 0xff]))).toThrow("Unsupported CBOR");
    // Duplicate map key { "a": 1, "a": 2 }
    expect(() => decodeDagCbor(new Uint8Array([0xa2, 0x61, 0x61, 0x01, 0x61, 0x61, 0x02]))).toThrow(
      "Duplicate",
    );
    // __proto__ map key rejected
    expect(() => decodeDagCbor(encodeDagCbor({ ["__proto__"]: 1 }))).toThrow("__proto__");
    // Trailing bytes rejected on frame decode
    const frame = encodeAtprotoEventFrame({ op: -1 }, { error: "E", message: "m" });
    const withTrailing = new Uint8Array(frame.byteLength + 1);
    withTrailing.set(frame, 0);
    expect(() => decodeAtprotoEventFrame(withTrailing)).toThrow("Trailing bytes");
    // Depth limit enforced
    expect(() => decodeDagCbor(encodeDagCbor([[[1]]]), { maxDepth: 2 })).toThrow("depth");
    // Array length and total item count limits enforced
    expect(() => decodeDagCbor(encodeDagCbor([1, 2, 3, 4]), { maxItems: 3 })).toThrow(
      "item length",
    );
    expect(() =>
      decodeDagCbor(
        encodeDagCbor([
          [1, 2],
          [3, 4],
        ]),
        { maxItems: 4 },
      ),
    ).toThrow("item count");
    // Byte length limit enforced
    expect(() => decodeDagCbor(encodeDagCbor("abcdef"), { maxBytes: 4 })).toThrow("limit of 4");
  });
});
