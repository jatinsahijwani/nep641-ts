/**
 * Signature verification for ed25519 and secp256k1.
 *
 * Ported from `nep641/src/access_keys.rs:95-130`, `crypto/src/ed25519.rs:9-39`
 * and `crypto/src/secp256k1.rs:13-57`.
 *
 * This is the only module in the package that imports `@noble/curves`, for the
 * same reason `codec/borsh.ts` is the only one importing `borsh`: the surface
 * is small and the consequences of it changing are large.
 *
 * Every function here returns a `boolean` rather than throwing, matching
 * `AccessKeyAuthorization::verify` (`access_keys.rs:47-50`). A malformed key, a
 * malformed signature and a well-formed signature over the wrong bytes are all
 * simply "does not verify". The resolver reports them all as
 * `invalid-signature`: see `docs/ERRORS.md`.
 */

import { ed25519 } from "@noble/curves/ed25519.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { mod } from "@noble/curves/abstract/modular.js";
import {
  bytesToNumberLE,
  concatBytes,
  equalBytes,
} from "@noble/curves/utils.js";
import { sha512 } from "@noble/hashes/sha2.js";

import {
  PUBLIC_KEY_LENGTHS,
  SIGNATURE_LENGTHS,
  type PublicKey,
  type Signature,
} from "./keys.js";

/** The ed25519 group order, ℓ. */
const ED25519_ORDER = ed25519.Point.Fn.ORDER;

/** SEC-1 tag byte for an uncompressed point, stripped from NEAR's encoding. */
const SEC1_UNCOMPRESSED_TAG = 0x04;

/**
 * Verify an ed25519 signature over `message`.
 *
 * This reproduces `Ed25519::verify` (`crypto/src/ed25519.rs:17-38`), which is
 * an explicit low-order-key rejection followed by **dalek's ordinary
 * `verify()`, not `verify_strict()`**. Spelling the equation out here rather
 * than calling `ed25519.verify` is deliberate, because the two are not the
 * same function:
 *
 * | Check | Reference | `@noble/curves` `verify` |
 * | ----- | --------- | ------------------------ |
 * | small-order `A` | rejected (`ed25519.rs:18-22`) | rejected only when `zip215: false` |
 * | non-canonical `A` encoding (`y ≥ p`) | **accepted**, `y` is reduced | rejected when `zip215: false` |
 * | `s` outside `[0, ℓ)` | rejected (`signature.rs:89-94`) | rejected |
 * | equation | **cofactorless**, compare compressed `R` bytes (`verifying.rs:221-226`) | **cofactored**, `clearCofactor().is0()` |
 *
 * The last row is the one that matters. A public key carrying an order-8
 * torsion component, signed honestly, satisfies the cofactored equation and
 * fails the cofactorless one — so a verifier built on `ed25519.verify` accepts
 * an authorization every NEP-641 contract rejects. That is a false accept in an
 * authorization library, which is the wrong direction to be wrong in. The
 * `verify_cases.ed25519_torsion_public_key` vector is exactly that signature;
 * the generator asserts both halves of the claim before emitting it.
 *
 * Nothing below implements field or group arithmetic. Every step is a
 * documented `@noble/curves` primitive; only the order they are composed in is
 * ported.
 */
function verifyEd25519(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  let a;
  try {
    // `zip215: true` is the permissive decoding: take the low 255 bits as `y`
    // and recover `x`, accepting `y >= p`. That is what
    // `CompressedEdwardsY::decompress` does, so `VerifyingKey::from_bytes`
    // (`verifying.rs:175-183`) accepts such a key. Passing `false` here would
    // reject keys the reference accepts.
    a = ed25519.Point.fromBytes(publicKey, true);
  } catch {
    // The `y` coordinate has no corresponding `x` on the curve.
    return false;
  }

  // `is_weak()`: low-order keys sign almost every message.
  // `ed25519.rs:18-22`, `verifying.rs:200-202`.
  if (a.isSmallOrder()) {
    return false;
  }

  const r = signature.subarray(0, 32);
  const s = bytesToNumberLE(signature.subarray(32, 64));

  // `Scalar::from_canonical_bytes`, i.e. 0 <= s < ℓ. `signature.rs:89-94`.
  // `bytesToNumberLE` is unsigned, so the lower bound holds by construction.
  if (s >= ED25519_ORDER) {
    return false;
  }

  // k = SHA-512(R ‖ A ‖ M) reduced mod ℓ. `verifying.rs:544-545, 558`.
  const k = mod(
    bytesToNumberLE(sha512(concatBytes(r, publicKey, message))),
    ED25519_ORDER,
  );

  // The verification equation, -[k]A + [s]B, compressed and compared as bytes.
  // `verifying.rs:557-563`. `multiplyUnsafe` accepts a zero scalar, which
  // `multiply` rejects and dalek permits; it is also variable-time, matching
  // dalek's own `vartime_double_scalar_mul_basepoint`. Verification runs
  // entirely on public data, so that is not a leak.
  const expectedR = ed25519.Point.BASE.multiplyUnsafe(s).subtract(
    a.multiplyUnsafe(k),
  );

  // Comparing the *compressed encodings* rather than the points is what makes
  // this cofactorless, and is also why a non-canonical `R` can never match: a
  // recomputed point always compresses canonically.
  return equalBytes(expectedR.toBytes(), r);
}

/**
 * Verify a secp256k1 signature over a 32-byte prehash.
 *
 * Ported from `Secp256k1::verify` (`crypto/src/secp256k1.rs:20-56`) together
 * with the conversion the caller performs first
 * (`access_keys.rs:116-123`). Three things a naive port gets wrong:
 *
 * 1. **The prehash must be exactly 32 bytes.** `secp256k1.rs:22-25` returns
 *    false for anything else rather than hashing it.
 * 2. **The recovery byte is validated even though it is never used.**
 *    `access_keys.rs:120-122` converts the 65-byte recoverable signature into a
 *    plain one through `TryFrom<&Secp256k1RecoverableSignature>`
 *    (`secp256k1.rs:322-333`), which calls `RecoveryId::from_byte` and returns
 *    `None` above 3. Slicing off the first 64 bytes accepts blobs the reference
 *    rejects — see `verify_cases.secp256k1_recovery_byte_out_of_range`.
 * 3. **High-S signatures are rejected.** `secp256k1.rs:47-51` guards against
 *    malleability, and `@noble/curves` does the same under its default
 *    `lowS: true`.
 */
function verifySecp256k1(
  publicKey: Uint8Array,
  prehash: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (prehash.length !== 32) {
    return false;
  }

  const recoveryId = signature[64];
  if (recoveryId === undefined || recoveryId > 3) {
    return false;
  }

  try {
    return secp256k1.verify(
      signature.subarray(0, 64),
      prehash,
      // NEAR stores the uncompressed point with the SEC-1 tag stripped
      // (`secp256k1.rs:210-219`), so it goes back on here.
      concatBytes(Uint8Array.of(SEC1_UNCOMPRESSED_TAG), publicKey),
      // `prehash: false` because the argument already *is* the digest; noble
      // would otherwise SHA-256 it a second time.
      { prehash: false, lowS: true },
    );
  } catch {
    // A point off the curve, or r/s outside [1, n).
    return false;
  }
}

/**
 * Verify `signature` over `message` for `publicKey`.
 *
 * The curves must match. A signature on one curve paired with a key on another
 * is rejected before any cryptography runs, which is the `_ => false` arm at
 * `access_keys.rs:126-127` — the reference does not attempt to reinterpret the
 * bytes.
 *
 * `message` is whatever the signature scheme commits to. Under the only schema
 * NEP-641 defines today that is the 32-byte NEP-413 prehash, but ed25519 signs
 * arbitrary-length messages, so this does not assume a length except where
 * secp256k1 requires one.
 *
 * @returns whether the signature is valid. Never throws.
 */
export function verifySignature(
  publicKey: PublicKey,
  message: Uint8Array,
  signature: Signature,
): boolean {
  // Curve mismatch. `access_keys.rs:126-127`.
  if (publicKey.curve !== signature.curve) {
    return false;
  }

  // Lengths are unrepresentable-if-wrong in Rust, where these are fixed-size
  // arrays. Here they are checked, and a mismatch is a failed verification
  // rather than a thrown error, so that a hostile blob cannot turn a
  // verification call into an exception.
  if (
    publicKey.bytes.length !== PUBLIC_KEY_LENGTHS[publicKey.curve] ||
    signature.bytes.length !== SIGNATURE_LENGTHS[signature.curve]
  ) {
    return false;
  }

  return publicKey.curve === "ed25519"
    ? verifyEd25519(publicKey.bytes, message, signature.bytes)
    : verifySecp256k1(publicKey.bytes, message, signature.bytes);
}
