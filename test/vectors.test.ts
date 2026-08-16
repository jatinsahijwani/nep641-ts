import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { serializeOffchainMessage } from "../src/codec/schema.js";
import { offchainMessageHash } from "../src/hash.js";
import type { OffchainMessage } from "../src/message.js";
import {
  nanosToRfc3339,
  rfc3339ToNanos,
  truncateSubseconds,
} from "../src/timestamp.js";

/**
 * A vector emitted by `tools/vectors`, which links the Rust reference
 * implementation directly. Every derived value below was produced by the same
 * code a deployed contract is verified against.
 */
interface Vector {
  readonly name: string;
  readonly note: string;
  readonly chain_id: string;
  readonly signer_id: string;
  readonly path: string[];
  readonly timestamp_nanos: string;
  readonly timestamp_rfc3339: string;
  readonly payload: string;
  readonly borsh_hex: string;
  readonly hash_hex: string;
  readonly json: string;
  readonly nep413_recipient: string;
  readonly nep413_nonce_hex: string;
}

const vectors: Vector[] = JSON.parse(
  readFileSync(
    new URL("./fixtures/offchain-message-vectors.json", import.meta.url),
    "utf8",
  ),
) as Vector[];

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

const toMessage = (v: Vector): OffchainMessage => ({
  chainId: v.chain_id,
  signerId: v.signer_id,
  path: v.path,
  timestamp: BigInt(v.timestamp_nanos),
  payload: v.payload,
});

describe("reference vectors", () => {
  it("has a non-trivial number of vectors", () => {
    // Guards against the fixture file being emptied or truncated, which would
    // otherwise turn every it.each below into a silent no-op.
    expect(vectors.length).toBeGreaterThanOrEqual(20);
  });

  it.each(vectors)("$name: borsh encoding — $note", (v) => {
    expect(hex(serializeOffchainMessage(toMessage(v)))).toBe(v.borsh_hex);
  });

  it.each(vectors)("$name: canonical hash — $note", (v) => {
    expect(hex(offchainMessageHash(toMessage(v)))).toBe(v.hash_hex);
  });

  it.each(vectors)("$name: RFC-3339 rendering — $note", (v) => {
    // The reference formats the timestamp with the `time` crate's Rfc3339
    // description; this asserts the subsecond trailing-zero rule against real
    // output rather than against a reading of the formatter.
    expect(nanosToRfc3339(BigInt(v.timestamp_nanos))).toBe(v.timestamp_rfc3339);
  });

  it.each(vectors)("$name: RFC-3339 parsing — $note", (v) => {
    expect(rfc3339ToNanos(v.timestamp_rfc3339)).toBe(BigInt(v.timestamp_nanos));
  });
});

describe("invariants the reference asserts", () => {
  it.each(vectors)("$name: the NEP-413 nonce is the canonical hash", (v) => {
    // nep641/src/message.rs:270-271. Asserted rather than assumed, because
    // stage 2 depends on it.
    expect(v.nep413_nonce_hex).toBe(v.hash_hex);
  });

  it.each(vectors)("$name: the recipient timestamp is truncated", (v) => {
    // The recipient carries whole seconds while the hash carries full
    // precision, so the two representations must not be interchanged.
    const truncated = nanosToRfc3339(
      truncateSubseconds(BigInt(v.timestamp_nanos)),
    );
    expect(v.nep413_recipient.endsWith(` @ ${truncated}`)).toBe(true);
    expect(truncated).not.toContain(".");
  });

  it.each(vectors)("$name: JSON omits an empty path", (v) => {
    // `skip_serializing_if = "Vec::is_empty"` governs JSON only. This is the
    // other half of the Borsh assertion above, where the empty path is still
    // encoded as a zero count.
    const parsed = JSON.parse(v.json) as Record<string, unknown>;
    expect("path" in parsed).toBe(v.path.length > 0);
  });

  it.each(vectors)("$name: JSON carries the RFC-3339 timestamp", (v) => {
    const parsed = JSON.parse(v.json) as { timestamp: string };
    expect(parsed.timestamp).toBe(v.timestamp_rfc3339);
  });
});

describe("coverage", () => {
  it("covers an empty path and a path deeper than two", () => {
    // Path orientation errors are invisible at depth 0 and 1, where a path is
    // its own reverse. See docs/SPEC-NOTES.md#path-orientation-the-rev_path-trap.
    expect(vectors.some((v) => v.path.length === 0)).toBe(true);
    expect(vectors.some((v) => v.path.length > 2)).toBe(true);
  });

  it("covers every subsecond digit count that changes the rendering", () => {
    // Digits between "." and the trailing "Z", or zero when there is no
    // fractional part at all.
    const digitCounts = new Set(
      vectors.map(
        (v) => /\.(\d+)Z$/.exec(v.timestamp_rfc3339)?.[1]?.length ?? 0,
      ),
    );
    // A bare second, plus the 1-, 2-, 3- and 9-digit renderings. The 1- and
    // 2-digit cases are the ones the reference's own tests never exercise.
    for (const digits of [0, 1, 2, 3, 9]) {
      expect(digitCounts).toContain(digits);
    }
  });

  it("covers a payload whose byte length differs from its length in code units", () => {
    expect(
      vectors.some(
        (v) => new TextEncoder().encode(v.payload).length !== v.payload.length,
      ),
    ).toBe(true);
  });

  it("covers an empty payload and one past a single hash block", () => {
    expect(vectors.some((v) => v.payload === "")).toBe(true);
    expect(vectors.some((v) => v.payload.length > 512)).toBe(true);
  });
});
