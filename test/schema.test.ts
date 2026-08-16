import { describe, expect, it } from "vitest";

import {
  MessageEncodingError,
  serializeOffchainMessage,
} from "../src/codec/schema.js";
import { TimestampRangeError } from "../src/errors.js";
import type { OffchainMessage } from "../src/message.js";
import { MAX_TIMESTAMP_NANOS, rfc3339ToNanos } from "../src/timestamp.js";

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

const utf8 = (s: string): string => hex(new TextEncoder().encode(s));

/** u32 little-endian, as a hex string. */
const u32 = (n: number): string => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, n, true);
  return hex(bytes);
};

/** A borsh string: u32 byte length, then UTF-8. */
const str = (s: string): string => u32(new TextEncoder().encode(s).length) + utf8(s);

// The message from the reference hash doctest, nep641/src/message.rs:203-209.
const TIMESTAMP = rfc3339ToNanos("2026-08-05T07:28:00.123456789Z");
const TIMESTAMP_LE = "15cdd70c1fd8c818";

const DELEGATED: OffchainMessage = {
  chainId: "mainnet",
  signerId: "extension.near",
  path: ["wallet.near"],
  timestamp: TIMESTAMP,
  payload: "Hello, Near!",
};

const TOP_LEVEL: OffchainMessage = {
  ...DELEGATED,
  signerId: "wallet.near",
  path: [],
};

describe("serializeOffchainMessage", () => {
  it("encodes the fields in declaration order with no framing", () => {
    // nep641/src/message.rs:27-90. Built up segment by segment so that a
    // failure points at the field that moved rather than at one long literal.
    const expected =
      str("mainnet") + // chain_id
      str("extension.near") + // signer_id
      u32(1) +
      str("wallet.near") + // path
      TIMESTAMP_LE + // timestamp, u64 LE nanoseconds
      str("Hello, Near!"); // payload

    expect(hex(serializeOffchainMessage(DELEGATED))).toBe(expected);
  });

  it("encodes an empty path as a bare zero count", () => {
    // The point of this test. `skip_serializing_if = "Vec::is_empty"` governs
    // JSON only, so an empty path still contributes four bytes to the hash
    // preimage. See docs/SPEC-NOTES.md#path-is-always-borsh-encoded.
    const expected =
      str("mainnet") +
      str("wallet.near") +
      u32(0) + // path: present, empty
      TIMESTAMP_LE +
      str("Hello, Near!");

    const encoded = hex(serializeOffchainMessage(TOP_LEVEL));
    expect(encoded).toBe(expected);
    expect(encoded).toContain(u32(0) + TIMESTAMP_LE);
  });

  it("encodes each path element in order", () => {
    const encoded = hex(
      serializeOffchainMessage({
        ...DELEGATED,
        path: ["wallet.near", "v1.signer"],
      }),
    );
    expect(encoded).toContain(u32(2) + str("wallet.near") + str("v1.signer"));
  });

  it("length-prefixes strings by byte count, not character count", () => {
    // A multi-byte payload whose character count differs from its byte count.
    const encoded = hex(
      serializeOffchainMessage({ ...DELEGATED, payload: "日本語" }),
    );
    expect(encoded.endsWith(str("日本語"))).toBe(true);
    expect(encoded).toContain(u32(9)); // 3 characters, 9 bytes
  });

  it("does not depend on the property order of the input object", () => {
    const reordered: OffchainMessage = {
      payload: DELEGATED.payload,
      timestamp: DELEGATED.timestamp,
      path: DELEGATED.path,
      signerId: DELEGATED.signerId,
      chainId: DELEGATED.chainId,
    };
    expect(hex(serializeOffchainMessage(reordered))).toBe(
      hex(serializeOffchainMessage(DELEGATED)),
    );
  });

  it("accepts empty strings", () => {
    const encoded = hex(
      serializeOffchainMessage({ ...TOP_LEVEL, payload: "", chainId: "" }),
    );
    expect(encoded).toBe(
      u32(0) + str("wallet.near") + u32(0) + TIMESTAMP_LE + u32(0),
    );
  });
});

describe("rejected messages", () => {
  it("rejects a timestamp passed as a number", () => {
    // borsh would accept it and silently encode a different instant, because
    // a nanosecond timestamp exceeds Number.MAX_SAFE_INTEGER.
    const msg = { ...DELEGATED, timestamp: 1_785_914_880_123_456_789 };
    expect(() =>
      serializeOffchainMessage(msg as unknown as OffchainMessage),
    ).toThrow(MessageEncodingError);
  });

  it("rejects a pre-epoch timestamp rather than wrapping it", () => {
    expect(() =>
      serializeOffchainMessage({ ...DELEGATED, timestamp: -1n }),
    ).toThrow(TimestampRangeError);
  });

  it("rejects a timestamp beyond u64", () => {
    expect(() =>
      serializeOffchainMessage({
        ...DELEGATED,
        timestamp: MAX_TIMESTAMP_NANOS + 1n,
      }),
    ).toThrow(TimestampRangeError);
  });

  it("accepts the boundary values", () => {
    expect(() =>
      serializeOffchainMessage({ ...DELEGATED, timestamp: 0n }),
    ).not.toThrow();
    expect(() =>
      serializeOffchainMessage({
        ...DELEGATED,
        timestamp: MAX_TIMESTAMP_NANOS,
      }),
    ).not.toThrow();
  });

  it("rejects a path that is not an array", () => {
    const msg = { ...DELEGATED, path: "wallet.near" };
    expect(() =>
      serializeOffchainMessage(msg as unknown as OffchainMessage),
    ).toThrow(MessageEncodingError);
  });
});
