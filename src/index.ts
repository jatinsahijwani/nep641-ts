/**
 * nep641-ts — a TypeScript implementation of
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
  NEP413_PAYLOAD_SCHEMA,
  NEP413_PREHASH_SCHEMA,
  OFFCHAIN_MESSAGE_SCHEMA,
  serializeNep413PrehashPreimage,
  serializeOffchainMessage,
} from "./codec/schema.js";

export type {
  AccountId,
  JsonPayload,
  OffchainMessage,
} from "./message.js";
export {
  ACCOUNT_ID_MAX_LENGTH,
  ACCOUNT_ID_MIN_LENGTH,
  depth,
  isTopLevel,
  isValidAccountId,
  topLevelId,
} from "./message.js";

export type {
  AccessKeyAuthorization,
  AccessKeySchema,
} from "./access-keys.js";
export {
  AuthorizationParseError,
  accessKeyAuthorizationPrehash,
  formatAccessKeyAuthorization,
  parseAccessKeyAuthorization,
  verifyAccessKeyAuthorization,
} from "./access-keys.js";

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
export {
  NEP413_PREFIX_TAG,
  Nep413PayloadParseError,
  formatNep413Payload,
  nep413Prehash,
  nep413Recipient,
  offchainMessagePrehash,
  parseNep413Payload,
  toNep413Payload,
} from "./nep413.js";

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

export type {
  FetchLike,
  HttpTransportOptions,
  RpcRequest,
  RpcResponse,
  RpcTransport,
} from "./resolver/transport.js";
export { httpTransport } from "./resolver/transport.js";

export type {
  AccountFailure,
  InvalidRequestFailure,
  NotAccessKey,
  ResolutionNode,
  ResolveFailure,
  RpcFailureKind,
  TemporaryFailure,
  UnclassifiedFailure,
} from "./resolver/failure.js";
export { ResolveError } from "./resolver/failure.js";

export type { ResolverLimits } from "./resolver/resolver.js";
export { RpcResolver } from "./resolver/resolver.js";
