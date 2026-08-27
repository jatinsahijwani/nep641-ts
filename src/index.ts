/**
 * nep641 — a TypeScript implementation of
 * [NEP-641](https://github.com/near/NEPs/blob/master/neps/nep-0641.md),
 * offchain authorizations for NEAR smart contracts.
 *
 * The public surface is re-exported here; nothing else is a supported entry
 * point.
 */

/** Version of the NEP-641 standard this package implements. */
export const NEP641_VERSION = "1.0.0";

export { DOMAIN_SEPARATOR, offchainMessageHash } from "./hash.js";

export {
  MessageEncodingError,
  OFFCHAIN_MESSAGE_SCHEMA,
  serializeOffchainMessage,
} from "./codec/schema.js";

export type {
  AccountId,
  JsonPayload,
  OffchainMessage,
} from "./message.js";
export { depth, isTopLevel, topLevelId } from "./message.js";

export {
  Nep641Error,
  ParseCurveError,
  TimestampFormatError,
  TimestampRangeError,
} from "./errors.js";

export type { Curve, PublicKey, Signature } from "./keys.js";
export {
  PUBLIC_KEY_LENGTHS,
  SIGNATURE_LENGTHS,
  formatPublicKey,
  formatSignature,
  parsePublicKey,
  parseSignature,
  toImplicitAccountId,
} from "./keys.js";

export type { Nep413Payload } from "./nep413.js";
export { nep413Recipient, toNep413Payload } from "./nep413.js";

export { verifySignature } from "./verify.js";

export {
  MAX_TIMESTAMP_NANOS,
  MIN_TIMESTAMP_NANOS,
  NANOS_PER_SECOND,
  assertSerializableTimestamp,
  nanosToRfc3339,
  nowNanos,
  rfc3339ToNanos,
  truncateSubseconds,
} from "./timestamp.js";
