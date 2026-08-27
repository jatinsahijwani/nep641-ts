/**
 * Borsh encoding of {@link OffchainMessage}.
 *
 * This is the byte-level heart of the package: the canonical hash is taken
 * over exactly these bytes, so every decision here is cited back to the Rust
 * reference. See `docs/SPEC-NOTES.md#borsh-layout-of-offchainmessage`.
 */

import { Nep641Error } from "../errors.js";
import type { OffchainMessage } from "../message.js";
import type { Nep413Payload } from "../nep413.js";
import { assertSerializableTimestamp } from "../timestamp.js";
import {
  type BorshStructSchema,
  STRING,
  U8,
  U32,
  U64,
  fixedArray,
  option,
  serialize,
  struct,
  vec,
} from "./borsh.js";

/**
 * Borsh schema for {@link OffchainMessage}.
 *
 * `OffchainMessage` derives `BorshSerialize` with no field-level override
 * except on `timestamp` (`nep641/src/message.rs:21-25`), so the fields encode
 * in declaration order with no framing. Field by field:
 *
 * 1. `chain_id: String` — u32 little-endian byte length, then UTF-8
 *    (`nep641/src/message.rs:32`).
 * 2. `signer_id: AccountId` — identical to a `String`. `AccountId`'s Borsh
 *    implementation delegates straight to its inner `Box<str>`
 *    (`near-account-id-2.6.0/src/borsh.rs:9-13`), so there is no length quirk
 *    and no validation on the write path
 *    (`nep641/src/message.rs:38`).
 * 3. `path: Vec<AccountId>` — u32 little-endian element count, then each
 *    element as above. **Always encoded, including when empty**, where it
 *    contributes a bare four-byte zero count. The
 *    `skip_serializing_if = "Vec::is_empty"` that makes this look optional sits
 *    inside a `cfg_attr(feature = "serde", ...)` block
 *    (`nep641/src/message.rs:48-52`) and governs JSON only; the Borsh
 *    `cfg_attr` block (`nep641/src/message.rs:21-25`) carries no field-level
 *    attribute for `path`.
 * 4. `timestamp: Timestamp` — u64 little-endian **nanoseconds**, via
 *    `As::<TimestampNanoSeconds<u64>>` (`nep641/src/message.rs:69-82`), which
 *    reads `as_nanos() -> i128` (`defuse-time/src/lib.rs:139-141`) and narrows
 *    it with `u64::try_from` (`defuse-time/src/borsh.rs:93-96`, applied at
 *    `:24-28`). That narrowing is what makes pre-epoch instants unencodable.
 * 5. `payload: String` — u32 little-endian byte length, then UTF-8
 *    (`nep641/src/message.rs:89`).
 */
export const OFFCHAIN_MESSAGE_SCHEMA: BorshStructSchema = struct({
  chain_id: STRING,
  signer_id: STRING,
  path: vec(STRING),
  timestamp: U64,
  payload: STRING,
});

/**
 * A message field holds a value that cannot be encoded.
 *
 * Distinct from a timestamp range error, which has its own type because it is
 * the failure a caller is most likely to hit.
 */
export class MessageEncodingError extends Nep641Error {}

/**
 * Borsh-encode an {@link OffchainMessage}.
 *
 * The result is the preimage the canonical hash is taken over, after the domain
 * separator. Exported because it is useful for debugging a hash mismatch
 * against another implementation.
 *
 * @throws {TimestampRangeError} if the timestamp is outside the `u64`
 * nanosecond range.
 * @throws {MessageEncodingError} if a field has the wrong runtime type.
 */
export function serializeOffchainMessage(msg: OffchainMessage): Uint8Array {
  // `borsh` accepts a plain `number` for a u64 and converts it without
  // complaint. Every realistic nanosecond timestamp is past
  // Number.MAX_SAFE_INTEGER, so such a value has already lost precision before
  // the encoder sees it, and the result would be a well-formed encoding of the
  // wrong instant — a valid-looking hash that no contract will accept.
  // TypeScript stops this at the call site; JavaScript callers get this check.
  if (typeof msg.timestamp !== "bigint") {
    throw new MessageEncodingError(
      `timestamp must be a bigint of UNIX nanoseconds, received ` +
        `${typeof msg.timestamp}. A number cannot hold a nanosecond timestamp ` +
        `exactly and would be encoded as a different instant.`,
    );
  }

  assertSerializableTimestamp(msg.timestamp);

  if (!Array.isArray(msg.path)) {
    throw new MessageEncodingError(
      `path must be an array of account IDs, received ${typeof msg.path}`,
    );
  }

  return serialize(OFFCHAIN_MESSAGE_SCHEMA, {
    // Wire field names are snake_case; the domain type is camelCase.
    chain_id: msg.chainId,
    signer_id: msg.signerId,
    path: msg.path,
    timestamp: msg.timestamp,
    payload: msg.payload,
  });
}

/**
 * [NEP-461][nep461] offchain prefix tag for NEP-413: `2^31 + 413`.
 *
 * Derived as `(1u32 << 31) + NEP_NUMBER` (`nep461/src/lib.rs:7`) with
 * `NEP_NUMBER = 413` (`nep413/src/lib.rs:54`), and asserted equal to
 * `2147484061` by the reference's own doctest at `nep413/src/lib.rs:52`.
 *
 * It lives here, next to the schema, because that is all it is: the first four
 * bytes of the preimage. Its purpose is to make the signed bytes an invalid
 * NEAR transaction — a transaction begins with a `u32` length prefix for
 * `signer_id`, and a length of two billion is not a valid account ID
 * (`nep-0413.md:37`). That is what stops a signed offchain message from also
 * being a submittable transaction.
 *
 * [nep461]: https://github.com/near/NEPs/pull/461
 */
export const NEP413_PREFIX_TAG = 2_147_484_061;

/**
 * Borsh schema for a NEP-413 payload.
 *
 * `Nep413Payload` derives `BorshSerialize` with no field-level overrides
 * (`nep413/src/lib.rs:68`), so the fields encode in declaration order:
 *
 * 1. `message: String` — u32 LE byte length, then UTF-8.
 * 2. `nonce: [u8; 32]` — **32 raw bytes, no length prefix.** The length is
 *    part of the type (`nep413/src/lib.rs:73`). Encoding it as a `Vec<u8>`
 *    instead inserts four bytes into the middle of the preimage.
 * 3. `recipient: String` — u32 LE byte length, then UTF-8.
 * 4. `callback_url: Option<String>` — `0x00`, or `0x01` then the string. The
 *    `skip_serializing_if` next to it (`nep413/src/lib.rs:77-81`) governs JSON
 *    only; Borsh always writes the presence byte.
 *
 * Field names here are the Rust ones because this is the serialization
 * boundary, the one place snake_case belongs.
 */
export const NEP413_PAYLOAD_SCHEMA: BorshStructSchema = struct({
  message: STRING,
  nonce: fixedArray(U8, 32),
  recipient: STRING,
  callback_url: option(STRING),
});

/**
 * Borsh schema for the prehash preimage, `(u32, Nep413Payload)`.
 *
 * The reference serializes a **tuple** (`nep413/src/lib.rs:35`). A Borsh tuple
 * is the plain concatenation of its elements with no framing of its own, so a
 * two-field struct emits identical bytes and reads better here.
 */
export const NEP413_PREHASH_SCHEMA: BorshStructSchema = struct({
  prefix_tag: U32,
  payload: NEP413_PAYLOAD_SCHEMA,
});

/**
 * Borsh-encode the preimage the NEP-413 prehash is taken over.
 *
 * Exported for the same reason {@link serializeOffchainMessage} is: when a
 * signature will not verify against another implementation, the preimage is
 * the thing worth diffing.
 *
 * @throws {MessageEncodingError} if `nonce` is not exactly 32 bytes.
 */
export function serializeNep413PrehashPreimage(
  payload: Nep413Payload,
): Uint8Array {
  // A short nonce would be zero-padded by the encoder into a well-formed
  // preimage for a message nobody wrote.
  if (payload.nonce.length !== 32) {
    throw new MessageEncodingError(
      `nonce must be exactly 32 bytes, received ${payload.nonce.length}. ` +
        `It is the canonical hash of the offchain message.`,
    );
  }

  return serialize(NEP413_PREHASH_SCHEMA, {
    prefix_tag: NEP413_PREFIX_TAG,
    payload: {
      message: payload.message,
      nonce: payload.nonce,
      recipient: payload.recipient,
      // Borsh has no `undefined`; absence is `null` to the encoder.
      callback_url: payload.callbackUrl ?? null,
    },
  });
}
