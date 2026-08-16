/**
 * Borsh encoding of {@link OffchainMessage}.
 *
 * This is the byte-level heart of the package: the canonical hash is taken
 * over exactly these bytes, so every decision here is cited back to the Rust
 * reference. See `docs/SPEC-NOTES.md#borsh-layout-of-offchainmessage`.
 */

import { Nep641Error } from "../errors.js";
import type { OffchainMessage } from "../message.js";
import { assertSerializableTimestamp } from "../timestamp.js";
import {
  type BorshStructSchema,
  STRING,
  U64,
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
