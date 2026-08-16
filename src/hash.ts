/**
 * The canonical hash of an {@link OffchainMessage}.
 *
 * ```text
 * SHA3-256( b"NEAR_NEP641_OFFCHAIN_MESSAGE/V1" || borsh(msg) )
 * ```
 *
 * This is the value every signature scheme ultimately commits to, which is
 * what binds all five envelope fields under any scheme. Under the NEP-413
 * schema it becomes the payload's `nonce`.
 *
 * Ported from `nep641/src/message.rs:216-227`.
 */

import { sha3_256 } from "@noble/hashes/sha3";

import { serializeOffchainMessage } from "./codec/schema.js";
import type { OffchainMessage } from "./message.js";

/**
 * Domain separator prefixed to the Borsh encoding before hashing.
 *
 * `b"NEAR_NEP641_OFFCHAIN_MESSAGE/V1"`, from `nep641/src/message.rs:94`. The
 * trailing `/V1` is part of the separator: a future revision of the envelope
 * would change it, so a signature over one version cannot be reinterpreted as
 * a signature over another.
 *
 * Exported as a `Uint8Array` rather than a string because it is prefixed to
 * the hasher as bytes. It is not a NUL-terminated or length-prefixed string —
 * the 31 ASCII bytes are fed to the hasher directly, with the Borsh encoding
 * appended immediately after.
 */
export const DOMAIN_SEPARATOR: Uint8Array = new TextEncoder().encode(
  "NEAR_NEP641_OFFCHAIN_MESSAGE/V1",
);

/**
 * Compute the canonical hash of an offchain message.
 *
 * The Rust reference streams the Borsh encoding straight into a hasher that was
 * already primed with the domain separator
 * (`Sha3_256::new_with_prefix(DOMAIN_SEPARATOR)`, then `borsh::to_writer`, at
 * `nep641/src/message.rs:222-224`). Doing it in two `update` calls here is
 * equivalent: a hash is defined over the concatenated byte stream, not over
 * how it was chunked.
 *
 * @returns the 32-byte hash.
 * @throws {TimestampRangeError} if the timestamp cannot be encoded as a `u64`
 * of nanoseconds.
 * @throws {MessageEncodingError} if a field has the wrong runtime type.
 */
export function offchainMessageHash(msg: OffchainMessage): Uint8Array {
  return sha3_256
    .create()
    .update(DOMAIN_SEPARATOR)
    .update(serializeOffchainMessage(msg))
    .digest();
}
