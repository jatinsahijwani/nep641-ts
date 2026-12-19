/**
 * Public keys and signatures, as `"<curve>:<base58>"`.
 *
 * Ported from `nep641/src/access_keys.rs:132-270` and
 * `crypto/src/fmt.rs`. Spec section: `Access-key authorization`.
 */

import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { base58 } from "@scure/base";

import { ParseCurveError } from "./errors.js";
import type { AccountId } from "./message.js";

/**
 * The signature curves NEP-641 recognises inside an access-key authorization.
 *
 * The Rust enums are `#[non_exhaustive]` with a `TODO: MlDsa65` sitting in
 * `PublicKey` (`access_keys.rs:145-151`), so this list is expected to grow.
 * Both `access_key` and `signature` must name the *same* curve for an
 * authorization to verify.
 */
export type Curve = "ed25519" | "secp256k1";

/**
 * A NEAR public key used as a full-access key.
 *
 * `bytes` is the raw key material, **not** the `"<curve>:..."` string, and its
 * length is fixed by the curve:
 *
 * | Curve | Bytes | Note |
 * | ----- | ----: | ---- |
 * | `ed25519` | 32 | `crypto/src/ed25519.rs:95-98` |
 * | `secp256k1` | 64 | `crypto/src/secp256k1.rs:188-191` |
 *
 * The secp256k1 form is the **uncompressed** point with the leading SEC-1
 * `0x04` tag byte stripped, which is NEAR's convention rather than the SEC-1
 * default. That is 64 bytes, not 65, and re-adding the tag is
 * {@link ./verify.ts}'s job, not the caller's.
 *
 * This is structurally identical to {@link Signature}, so TypeScript will not
 * catch the two being swapped at a call site. Every function here and in
 * `verify.ts` checks the byte length against the curve, so a swap fails at run
 * time instead — an ed25519 key is 32 bytes where its signature is 64.
 */
export interface PublicKey {
  readonly curve: Curve;
  readonly bytes: Uint8Array;
}

/**
 * A signature over the NEP-413 prehash.
 *
 * | Curve | Bytes | Note |
 * | ----- | ----: | ---- |
 * | `ed25519` | 64 | `crypto/src/ed25519.rs:173-176` |
 * | `secp256k1` | 65 | `crypto/src/secp256k1.rs:273-276` |
 *
 * The secp256k1 signature is **recoverable**: 64 bytes of `r ‖ s` followed by
 * a recovery byte. Verification never recovers anything, but the recovery byte
 * is still range-checked — see `verify.ts`.
 */
export interface Signature {
  readonly curve: Curve;
  readonly bytes: Uint8Array;
}

/** Raw key length in bytes, by curve. */
export const PUBLIC_KEY_LENGTHS: Readonly<Record<Curve, number>> = {
  ed25519: 32,
  secp256k1: 64,
};

/** Raw signature length in bytes, by curve. */
export const SIGNATURE_LENGTHS: Readonly<Record<Curve, number>> = {
  ed25519: 64,
  secp256k1: 65,
};

function isCurve(value: string): value is Curve {
  return value === "ed25519" || value === "secp256k1";
}

/**
 * Decode a `"<curve>:<base58>"` string.
 *
 * This implements the parser used *inside* an `AccessKeyAuthorization`
 * (`access_keys.rs:193-210` and `:253-270`), which is stricter than the
 * `TypedCurve::parse_base58` helper living one crate away
 * (`crypto/src/fmt.rs:17-28`). Two differences, both of which reject strings
 * the other accepts:
 *
 * - the curve name is matched **literally**, so `"Ed25519:..."` fails, where
 *   `parse_base58` compares case-insensitively (`fmt.rs:20`);
 * - the prefix is **required**, where `parse_base58` falls back to treating
 *   the whole string as base58 (`fmt.rs:24-26`).
 *
 * Both are confirmed by generated vectors rather than read off the source:
 * `parse_cases.uppercase_curve_prefix` and `parse_cases.prefixless_key`.
 */
function parseCurvePrefixed(
  value: string,
  lengths: Readonly<Record<Curve, number>>,
  what: string,
): { curve: Curve; bytes: Uint8Array } {
  // `split_once(':')` in Rust: split at the *first* colon only.
  const separator = value.indexOf(":");
  if (separator === -1) {
    throw new ParseCurveError(
      `${what} must be "<curve>:<base58>", received ` +
        `${JSON.stringify(value)} with no curve prefix`,
    );
  }

  const curve = value.slice(0, separator);
  if (!isCurve(curve)) {
    throw new ParseCurveError(
      `unsupported curve ${JSON.stringify(curve)} for ${what}; ` +
        `expected "ed25519" or "secp256k1" (matched exactly, lowercase)`,
    );
  }

  let bytes: Uint8Array;
  try {
    bytes = base58.decode(value.slice(separator + 1));
  } catch (cause) {
    throw new ParseCurveError(`${what} is not valid base58`, { cause });
  }

  // Exact length, as `checked_base58_decode_array` enforces
  // (`crypto/src/fmt.rs:59-71`). Note that a short input is not padded: the
  // Rust comment at `:64-65` records that the obvious `into_array_const()`
  // would zero-pad instead of failing, which is why the reference counts the
  // decoded bytes itself.
  const expected = lengths[curve];
  if (bytes.length !== expected) {
    throw new ParseCurveError(
      `${what} for ${curve} must decode to ${expected} bytes, ` +
        `received ${bytes.length}`,
    );
  }

  return { curve, bytes };
}

function assertLength(
  value: PublicKey | Signature,
  lengths: Readonly<Record<Curve, number>>,
  what: string,
): void {
  const expected = lengths[value.curve];
  if (value.bytes.length !== expected) {
    throw new ParseCurveError(
      `${what} for ${value.curve} must be ${expected} bytes, ` +
        `received ${value.bytes.length}`,
    );
  }
}

function formatCurvePrefixed(
  value: PublicKey | Signature,
  lengths: Readonly<Record<Curve, number>>,
  what: string,
): string {
  // The Rust newtypes are fixed-size arrays, so a wrong length is
  // unrepresentable there and `Display` has nothing to check
  // (`crypto/src/fmt.rs:7-14`). A `Uint8Array` has no such guarantee, and a
  // truncated key silently formatted into an authorization blob would fail
  // verification somewhere far from the mistake.
  assertLength(value, lengths, what);

  return `${value.curve}:${base58.encode(value.bytes)}`;
}

/**
 * Parse a public key from its `"<curve>:<base58>"` form.
 *
 * Nothing here validates that the bytes are a point on the curve — neither
 * does the reference, whose `FromStr` only length-checks
 * (`access_keys.rs:196-209`). An all-zero key parses fine and fails later, at
 * verification. The generated `parse_cases.key_all_zero` vector pins that.
 *
 * @throws {ParseCurveError} if the prefix, the base58, or the length is wrong.
 */
export function parsePublicKey(value: string): PublicKey {
  return parseCurvePrefixed(value, PUBLIC_KEY_LENGTHS, "public key");
}

/**
 * Parse a signature from its `"<curve>:<base58>"` form.
 *
 * @throws {ParseCurveError} if the prefix, the base58, or the length is wrong.
 */
export function parseSignature(value: string): Signature {
  return parseCurvePrefixed(value, SIGNATURE_LENGTHS, "signature");
}

/**
 * Render a public key as `"<curve>:<base58>"`.
 *
 * @throws {ParseCurveError} if `bytes` is the wrong length for the curve.
 */
export function formatPublicKey(key: PublicKey): string {
  return formatCurvePrefixed(key, PUBLIC_KEY_LENGTHS, "public key");
}

/**
 * Render a signature as `"<curve>:<base58>"`.
 *
 * @throws {ParseCurveError} if `bytes` is the wrong length for the curve.
 */
export function formatSignature(signature: Signature): string {
  return formatCurvePrefixed(signature, SIGNATURE_LENGTHS, "signature");
}

/**
 * Derive the implicit account ID this public key can claim.
 *
 * Ported from `access_keys.rs:156-169`. Two different derivations:
 *
 * | Curve | Account ID | Length |
 * | ----- | ---------- | -----: |
 * | `ed25519` | lowercase hex of the 32 key bytes | 64 |
 * | `secp256k1` | `"0x"` + hex of `Keccak-256(key)[12..32]` | 42 |
 *
 * The ed25519 form is NEAR's own implicit address; the secp256k1 form is an
 * Ethereum address, derived the Ethereum way from the same 64 tag-stripped
 * bytes.
 *
 * ## This is Keccak-256, not SHA3-256
 *
 * `defuse_digest::sha3::Keccak256` (`access_keys.rs:13`, used at `:164`) is
 * **legacy Keccak**, which differs from SHA3-256 only in its padding byte.
 * They produce entirely different digests and neither will complain. This is
 * now the third hash function in this package, and the three are used for
 * three unrelated purposes:
 *
 * | Hash | Where | Function |
 * | ---- | ----- | -------- |
 * | SHA3-256 | canonical message hash | `offchainMessageHash` |
 * | SHA-256 | NEP-413 prehash | `nep413Prehash` |
 * | Keccak-256 | secp256k1 implicit account | here |
 *
 * See `docs/SPEC-NOTES.md#three-hash-functions-live-in-this-code-path`.
 *
 * ## What this is *not*
 *
 * Deriving an account ID does not authorize anything. A resolver accepts an
 * implicit-derived ID only when the account does not exist on-chain yet, and
 * rejects it outright once the account exists without this key — the owner may
 * have removed it deliberately (`nep-0641.md:355-356`,
 * `resolver/access_keys.rs:93-101`). That check needs chain state and is
 * the resolver's, in `resolver/access-key.ts`.
 *
 * @throws {ParseCurveError} if `bytes` is the wrong length for the curve.
 */
export function toImplicitAccountId(key: PublicKey): AccountId {
  assertLength(key, PUBLIC_KEY_LENGTHS, "public key");

  if (key.curve === "ed25519") {
    // https://docs.near.org/concepts/protocol/account-id#implicit-address
    return bytesToHex(key.bytes);
  }

  // https://ethereum.org/en/developers/docs/accounts/#account-creation
  return `0x${bytesToHex(keccak_256(key.bytes).subarray(12, 32))}`;
}
