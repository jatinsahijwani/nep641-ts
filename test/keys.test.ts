import { describe, expect, it } from "vitest";

import { ParseCurveError } from "../src/errors.js";
import {
  PUBLIC_KEY_LENGTHS,
  SIGNATURE_LENGTHS,
  formatPublicKey,
  formatSignature,
  parsePublicKey,
  parseSignature,
} from "../src/keys.js";

import vectors from "./fixtures/access-key-vectors.json" with { type: "json" };

describe("lengths", () => {
  /**
   * These four numbers are the whole reason parsing is length-checked. The
   * secp256k1 key is the one that surprises: 64 bytes, because NEAR stores the
   * uncompressed point with the SEC-1 `0x04` tag stripped.
   */
  it("matches the reference newtypes", () => {
    expect(PUBLIC_KEY_LENGTHS).toEqual({ ed25519: 32, secp256k1: 64 });
    expect(SIGNATURE_LENGTHS).toEqual({ ed25519: 64, secp256k1: 65 });
  });
});

describe("parsing keys and signatures the reference produced", () => {
  it.each(vectors.signed)("round-trips $name", (vector) => {
    const key = parsePublicKey(vector.access_key);
    expect(key.curve).toBe(vector.curve);
    expect(key.bytes.length).toBe(
      PUBLIC_KEY_LENGTHS[key.curve as keyof typeof PUBLIC_KEY_LENGTHS],
    );
    expect(formatPublicKey(key)).toBe(vector.access_key);

    const signature = parseSignature(vector.signature);
    expect(signature.curve).toBe(vector.curve);
    expect(signature.bytes.length).toBe(
      SIGNATURE_LENGTHS[signature.curve as keyof typeof SIGNATURE_LENGTHS],
    );
    expect(formatSignature(signature)).toBe(vector.signature);
  });

  it("round-trips the schema examples from the reference", () => {
    // `access_keys.rs:364-375` and `:410-422`.
    const examples = [
      "ed25519:5TagutioHgKLh7KZ1VEFBYfgRkPtqnKm9LoMnJMJugxm",
      "secp256k1:3aMVMxsoAnHUbweXMtdKaN1uJaNwsfKv7wnc97SDGjXhyK62VyJwhPUPLZefKVthcoUcuWK6cqkSU4M542ipNxS3",
    ];
    for (const example of examples) {
      expect(formatPublicKey(parsePublicKey(example))).toBe(example);
    }

    const signatures = [
      "ed25519:DNxoVu7L7sHr9pcHGWQoJtPsrwheB8akht1JxaGpc9hGrpehdycXBMLJg4ph1bQ9bXdfoxJCbbwxj3Bdrda52eF",
      "secp256k1:7huDZxNnibusy6wFkbUBQ9Rqq2VmCKgTWYdJwcPj8VnciHjZKPa41rn5n6WZnMqSUCGRHWMAsMjKGtMVVmpETCeCs",
    ];
    for (const example of signatures) {
      expect(formatSignature(parseSignature(example))).toBe(example);
    }
  });
});

/**
 * The strict parser. Each of these is accepted by
 * `TypedCurve::parse_base58` one crate away and rejected here, which is the
 * whole point of porting the strict one — see `src/keys.ts`.
 */
describe("the strict curve prefix", () => {
  const valid = vectors.signed[0]!.access_key;

  it("requires a prefix", () => {
    const bare = valid.slice("ed25519:".length);
    expect(() => parsePublicKey(bare)).toThrow(ParseCurveError);
  });

  it("matches the curve name case-sensitively", () => {
    expect(() => parsePublicKey(valid.replace("ed25519:", "Ed25519:"))).toThrow(
      ParseCurveError,
    );
    expect(() => parsePublicKey(valid.replace("ed25519:", "ED25519:"))).toThrow(
      ParseCurveError,
    );
  });

  it("rejects curves outside the enum", () => {
    expect(() => parsePublicKey(valid.replace("ed25519:", "p256:"))).toThrow(
      ParseCurveError,
    );
    expect(() => parsePublicKey(valid.replace("ed25519:", ":"))).toThrow(
      ParseCurveError,
    );
  });

  it("splits at the first colon only", () => {
    // A second colon lands inside the base58 payload, which has no ':' in its
    // alphabet, so this fails as bad base58 rather than as a bad prefix.
    expect(() => parsePublicKey(`ed25519:${valid}`)).toThrow(ParseCurveError);
  });
});

describe("exact length", () => {
  const valid = vectors.signed[0]!.access_key;

  it("rejects a key that decodes short", () => {
    // 31 base58 '1's decode to 31 zero bytes, one short of an ed25519 key.
    expect(() =>
      parsePublicKey(`ed25519:${"1".repeat(31)}`),
    ).toThrow(ParseCurveError);
  });

  it("rejects a key that decodes long", () => {
    expect(() => parsePublicKey(`${valid}1`)).toThrow(ParseCurveError);
  });

  it("rejects a 32-byte value where a 64-byte signature is expected", () => {
    expect(() => parseSignature(valid)).toThrow(ParseCurveError);
  });

  /**
   * A well-formed key of the right length made entirely of zero bytes. Parsing
   * validates length, never the curve point — the reference's `FromStr` does
   * the same (`access_keys.rs:196-209`), and rejection happens later at
   * verification.
   */
  it("accepts an all-zero key of the right length", () => {
    const key = parsePublicKey(`ed25519:${"1".repeat(32)}`);
    expect(key.bytes).toEqual(new Uint8Array(32));
  });

  it("rejects invalid base58", () => {
    // '0', 'O', 'I' and 'l' are excluded from the base58 alphabet.
    expect(() => parsePublicKey("ed25519:0OIl")).toThrow(ParseCurveError);
  });

  it("rejects an empty payload", () => {
    expect(() => parsePublicKey("ed25519:")).toThrow(ParseCurveError);
  });
});

describe("formatting", () => {
  /**
   * The Rust newtypes are fixed-size arrays, so this failure cannot exist
   * there. In TypeScript it can, and a truncated key formatted into an
   * authorization blob would fail verification a long way from the mistake.
   */
  it("rejects bytes of the wrong length for the curve", () => {
    expect(() =>
      formatPublicKey({ curve: "ed25519", bytes: new Uint8Array(31) }),
    ).toThrow(ParseCurveError);
    expect(() =>
      formatSignature({ curve: "secp256k1", bytes: new Uint8Array(64) }),
    ).toThrow(ParseCurveError);
  });

  it("preserves leading zero bytes through base58", () => {
    // Base58 has no fixed width, so leading zeros are encoded as leading '1's
    // and are easy to lose. A key with a zero first byte is perfectly ordinary.
    const bytes = new Uint8Array(32);
    bytes[31] = 1;
    const formatted = formatPublicKey({ curve: "ed25519", bytes });
    expect(parsePublicKey(formatted).bytes).toEqual(bytes);
  });
});
