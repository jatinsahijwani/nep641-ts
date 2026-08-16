import { describe, expect, it } from "vitest";

import { DOMAIN_SEPARATOR, offchainMessageHash } from "../src/hash.js";
import type { OffchainMessage } from "../src/message.js";
import { rfc3339ToNanos } from "../src/timestamp.js";

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Vectors asserted by the Rust reference implementation's own doctests. These
 * are the values that make this port correct rather than merely
 * self-consistent, so they are cited individually.
 */
const REFERENCE_VECTORS: ReadonlyArray<{
  readonly source: string;
  readonly msg: OffchainMessage;
  readonly hash: string;
}> = [
  {
    // nep641/src/message.rs:203-214, the `hash()` doctest.
    source: "message.rs:203-214",
    msg: {
      chainId: "mainnet",
      signerId: "extension.near",
      path: ["wallet.near"],
      timestamp: rfc3339ToNanos("2026-08-05T07:28:00.123456789Z"),
      payload: "Hello, Near!",
    },
    hash: "ac9fc5df2a1da51c4e0446185c8e5b58b65f37d12c544d144fa8f026239962ae",
  },
  {
    // nep641/src/message.rs:238-258, the `into_nep413_payload()` doctest,
    // whose `nonce` is the canonical hash of the message above with a
    // two-element path.
    source: "message.rs:238-258",
    msg: {
      chainId: "mainnet",
      signerId: "extension.near",
      path: ["wallet.near", "v1.signer"],
      timestamp: rfc3339ToNanos("2026-08-05T07:28:00.123456789Z"),
      payload: "Hello, Near!",
    },
    hash: "039f8afb4ef2d76c621d3952f214bd2a080ce977ef351d52ff65a090eebbf72c",
  },
];

describe("DOMAIN_SEPARATOR", () => {
  it("is the exact byte string from the reference", () => {
    // nep641/src/message.rs:94
    expect(new TextDecoder().decode(DOMAIN_SEPARATOR)).toBe(
      "NEAR_NEP641_OFFCHAIN_MESSAGE/V1",
    );
    // 31 ASCII bytes, prefixed to the hasher with no length prefix and no
    // terminator.
    expect(DOMAIN_SEPARATOR).toHaveLength(31);
  });
});

describe("offchainMessageHash", () => {
  it.each(REFERENCE_VECTORS)(
    "matches the reference vector from $source",
    ({ msg, hash }) => {
      expect(hex(offchainMessageHash(msg))).toBe(hash);
    },
  );

  it("returns 32 bytes", () => {
    const vector = REFERENCE_VECTORS[0];
    expect(vector).toBeDefined();
    expect(offchainMessageHash(vector!.msg)).toHaveLength(32);
  });

  it("distinguishes the two reference vectors, which differ only in path", () => {
    // The path is part of the preimage, which is what stops a delegate's
    // signature being replayed under a different parent.
    const [first, second] = REFERENCE_VECTORS;
    expect(first!.msg.payload).toBe(second!.msg.payload);
    expect(first!.msg.timestamp).toBe(second!.msg.timestamp);
    expect(hex(offchainMessageHash(first!.msg))).not.toBe(
      hex(offchainMessageHash(second!.msg)),
    );
  });
});

describe("field binding", () => {
  const base: OffchainMessage = {
    chainId: "mainnet",
    signerId: "wallet.near",
    path: [],
    timestamp: rfc3339ToNanos("2026-08-05T07:28:00Z"),
    payload: "Hello, Near!",
  };

  const baseline = hex(offchainMessageHash(base));

  /**
   * Every field must change the hash. A field that did not would be a replay
   * vector: NEP-641 binds all five precisely so that a signature cannot be
   * reused across networks, accounts, delegation contexts or time.
   */
  it.each<[string, OffchainMessage]>([
    ["chainId", { ...base, chainId: "testnet" }],
    ["signerId", { ...base, signerId: "other.near" }],
    ["path", { ...base, path: ["parent.near"] }],
    ["timestamp", { ...base, timestamp: base.timestamp + 1n }],
    ["payload", { ...base, payload: "Hello, Near" }],
  ])("changes when %s changes", (_field, changed) => {
    expect(hex(offchainMessageHash(changed))).not.toBe(baseline);
  });

  it("is not affected by a subsecond difference being truncated away", () => {
    // The canonical hash uses the full-precision timestamp. Truncation applies
    // only to the NEP-413 recipient string, never to the hash.
    const precise = { ...base, timestamp: base.timestamp + 1n };
    expect(hex(offchainMessageHash(precise))).not.toBe(baseline);
  });

  it("is deterministic", () => {
    expect(hex(offchainMessageHash(base))).toBe(baseline);
    expect(hex(offchainMessageHash({ ...base }))).toBe(baseline);
  });
});
