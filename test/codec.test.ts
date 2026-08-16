import { describe, expect, it } from "vitest";

import {
  STRING,
  U32,
  U64,
  deserialize,
  serialize,
  struct,
  vec,
} from "../src/codec/borsh.js";

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * These pin the five Borsh primitives the canonical hash depends on. They are
 * the properties that would have to hold for any replacement of this module,
 * so they are asserted as raw bytes rather than by round-tripping.
 */
describe("borsh primitives", () => {
  it("encodes u32 little-endian", () => {
    expect(hex(serialize(U32, 1))).toBe("01000000");
    expect(hex(serialize(U32, 0))).toBe("00000000");
    expect(hex(serialize(U32, 0xdeadbeef))).toBe("efbeadde");
  });

  it("encodes u64 little-endian from a bigint", () => {
    expect(hex(serialize(U64, 0n))).toBe("0000000000000000");
    expect(hex(serialize(U64, 1n))).toBe("0100000000000000");
    // The timestamp from the reference hash doctest, message.rs:207.
    expect(hex(serialize(U64, 1_785_914_880_123_456_789n))).toBe(
      "15cdd70c1fd8c818",
    );
  });

  it("encodes the full u64 range", () => {
    const max = 18_446_744_073_709_551_615n;
    expect(hex(serialize(U64, max))).toBe("ffffffffffffffff");
    expect(deserialize(U64, serialize(U64, max))).toBe(max);
  });

  it("encodes a string as a u32 byte length then UTF-8", () => {
    expect(hex(serialize(STRING, ""))).toBe("00000000");
    expect(hex(serialize(STRING, "abc"))).toBe("03000000616263");
  });

  it("prefixes a string by its byte length, not its character count", () => {
    // Three characters, six UTF-8 bytes. Getting this wrong would silently
    // change the hash for any non-ASCII payload.
    const bytes = serialize(STRING, "日本語");
    expect(hex(bytes.slice(0, 4))).toBe("09000000");
    expect(bytes.length).toBe(4 + 9);
    expect(deserialize(STRING, bytes)).toBe("日本語");
  });

  it("encodes a vec as a u32 count then its elements", () => {
    expect(hex(serialize(vec(STRING), []))).toBe("00000000");
    expect(hex(serialize(vec(STRING), ["a"]))).toBe("010000000100000061");
    expect(hex(serialize(vec(STRING), ["a", "b"]))).toBe(
      "0200000001000000610100000062",
    );
  });

  it("encodes an empty vec as a bare zero count, not as nothing", () => {
    // This is what makes an empty `path` contribute four bytes to the hash
    // preimage. See docs/SPEC-NOTES.md#path-is-always-borsh-encoded.
    expect(serialize(vec(STRING), [])).toHaveLength(4);
  });

  it("encodes a struct as its fields in order, with no framing", () => {
    const schema = struct({ a: STRING, b: U32 });
    expect(hex(serialize(schema, { a: "x", b: 1 }))).toBe(
      "010000007801000000",
    );
    // Field order is the schema's, not the object literal's.
    expect(hex(serialize(schema, { b: 1, a: "x" }))).toBe(
      "010000007801000000",
    );
  });
});

describe("type checking", () => {
  it("rejects a value of the wrong kind", () => {
    expect(() => serialize(STRING, 42)).toThrow();
    expect(() => serialize(U32, 1n)).toThrow();
  });

  /**
   * The one gap in that checking, and the reason `timestamp` is guarded
   * separately where the message is serialized.
   *
   * `borsh` accepts a plain `number` for a `u64` and converts it without
   * complaint. For any value past `Number.MAX_SAFE_INTEGER` — which every
   * realistic nanosecond timestamp is — the conversion has already lost
   * precision before the encoder sees it, so the result is a well-formed
   * encoding of the wrong number, and therefore a valid-looking hash that no
   * contract will accept.
   *
   * TypeScript stops this at the call site because `timestamp` is typed
   * `bigint`. JavaScript consumers have no such protection.
   */
  it("accepts a number for u64 and silently loses precision past 2^53", () => {
    const exact = 1_785_914_880_123_456_789n;
    expect(hex(serialize(U64, exact))).toBe("15cdd70c1fd8c818");

    // The same literal as a Number has already been rounded by the time the
    // encoder receives it.
    expect(hex(serialize(U64, Number(exact)))).toBe("00cdd70c1fd8c818");
    expect(BigInt(Number(exact))).not.toBe(exact);
  });
});

describe("round trips", () => {
  it("recovers a nested structure", () => {
    const schema = struct({ name: STRING, path: vec(STRING), at: U64 });
    const value = { name: "wallet.near", path: ["a.near", "b.near"], at: 7n };
    expect(deserialize(schema, serialize(schema, value))).toEqual(value);
  });
});
