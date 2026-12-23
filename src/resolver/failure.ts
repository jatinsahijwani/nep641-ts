/**
 * Why a resolution failed.
 *
 * `docs/ERRORS.md` is the design note for everything here: what the categories
 * promise, which failure belongs to which, and which of two is reported.
 */

import { Nep641Error } from "../errors.js";
import { type PublicKey, formatPublicKey } from "../keys.js";
import type { AccountId } from "../message.js";

/** Where in the graph it happened. `path` is bottom-up, as everywhere here. */
export interface ResolutionNode {
  accountId: AccountId;
  path: readonly AccountId[];
}

/** The blob was not an access-key authorization, so no key was checked. */
export interface NotAccessKey {
  kind: "not-access-key";
  message: string;
}

interface FailureBase {
  /** Null when it happened before the walk: chain ID or block fetch. */
  node: ResolutionNode | null;
  /** Text from the contract or the RPC node, untouched, when there is any. */
  message?: string;
  /** The attempt that precedence did not report, when both failed. */
  otherAttempt?: ResolveFailure | NotAccessKey;
}

/** What can go wrong with any request, whatever it was for. */
export type RpcFailureKind =
  | { kind: "rpc-unavailable" }
  | { kind: "rpc-rejected" }
  | { kind: "block-not-found"; requested: string }
  /** `received` is null when the response did not name a block. */
  | { kind: "block-mismatch"; requested: string; received: string | null };

/** Nothing is known to be wrong. Try again, against a new block. */
export type TemporaryFailure = FailureBase & {
  category: "temporary";
} & RpcFailureKind;

/** The account, as it stands on chain, does not allow this. */
export type AccountFailure = FailureBase & { category: "account" } & (
    | { kind: "key-absent"; accessKey: PublicKey }
    | { kind: "key-not-full-access"; accessKey: PublicKey }
    | { kind: "account-not-found"; accessKey: PublicKey }
    | { kind: "no-resolver" }
    | { kind: "malformed-resolution" }
  );

/** This authorization will not work. Sign a new one. */
export type InvalidRequestFailure = FailureBase & {
  category: "invalid-request";
} & (
    | { kind: "invalid-account-id" }
    | { kind: "chain-id-mismatch"; expected: string; received: string }
    | { kind: "signer-id-mismatch"; expected: AccountId; received: AccountId }
    | {
        kind: "path-mismatch";
        expected: readonly AccountId[];
        received: readonly AccountId[];
      }
    | { kind: "invalid-signature" }
    | { kind: "encoding-failure" }
    | { kind: "timestamp-in-future"; timestamp: bigint; blockTimestamp: bigint }
    /**
     * A sub-authorization resolved to a payload other than the one its parent
     * named in `expect`. Charged to the sub-authorization. Compared as
     * strings, so two texts that look the same can differ: see
     * `docs/SPEC-NOTES.md`.
     */
    | { kind: "expect-mismatch"; expected: string; received: string }
    /**
     * A node at the depth cap asked for sub-authorizations. Charged to that
     * node. `limit` is the configured cap, as in the reference's
     * `MaxDepthExceeded` (`resolver/mod.rs:205`).
     */
    | { kind: "max-depth-exceeded"; limit: number }
    /**
     * A node's sub-authorizations would take the total past the cap. Charged
     * to that node. `limit` is the configured cap, as in the reference's
     * `TooManySubAuthorizations` (`resolver/mod.rs:213`).
     */
    | { kind: "too-many-sub-authorizations"; limit: number }
    /** The contract asked for sub-authorizations. Not supported yet. */
    | { kind: "pending-unsupported" }
  );

/**
 * The account's contract refused, and only its message says why.
 *
 * Show that message. It is required because it is all there is.
 */
export type UnclassifiedFailure = FailureBase & {
  category: "unclassified";
  kind: "contract-rejected";
  message: string;
};

/**
 * Switch on `category` for what to tell a user, or on `kind` for what exactly
 * happened. Kinds may be added, so a `switch` on `kind` needs a default that
 * falls back to the category.
 */
export type ResolveFailure =
  | TemporaryFailure
  | AccountFailure
  | InvalidRequestFailure
  | UnclassifiedFailure;

/**
 * A string as JSON, with everything outside printable ASCII escaped, so that
 * two texts that render alike, such as a precomposed and a decomposed
 * accent, do not print alike.
 */
function visible(text: string): string {
  return JSON.stringify(text).replace(
    /[^\x20-\x7e]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function describe(failure: ResolveFailure): string {
  switch (failure.kind) {
    case "rpc-unavailable":
      return "the RPC endpoint is unavailable";
    case "rpc-rejected":
      return "the RPC endpoint refused the request or gave an unusable answer";
    case "block-not-found":
      return `the RPC endpoint does not have block ${failure.requested}`;
    case "block-mismatch":
      return (
        `the response is for block ${failure.received ?? "(not stated)"}, ` +
        `not the requested ${failure.requested}`
      );
    case "key-absent":
      return `the account has no access key ${formatPublicKey(failure.accessKey)}`;
    case "key-not-full-access":
      return `access key ${formatPublicKey(failure.accessKey)} does not have full access`;
    case "account-not-found":
      return (
        `the account does not exist, and is not the implicit account of ` +
        formatPublicKey(failure.accessKey)
      );
    case "no-resolver":
      return "the account does not exist or has no contract with w_resolve_auth";
    case "malformed-resolution":
      return "the contract returned something other than a resolution";
    case "invalid-account-id":
      return "not a valid account ID";
    case "chain-id-mismatch":
      return `signed for chain ${JSON.stringify(failure.received)}, not ${JSON.stringify(failure.expected)}`;
    case "signer-id-mismatch":
      return `signed for account ${failure.received}`;
    case "path-mismatch":
      return (
        `signed for path ${JSON.stringify(failure.received)}, ` +
        `not ${JSON.stringify(failure.expected)}`
      );
    case "invalid-signature":
      return "invalid signature";
    case "encoding-failure":
      return "the message cannot be encoded";
    case "timestamp-in-future":
      return "the message is from the future";
    case "expect-mismatch":
      return (
        `resolved to ${visible(failure.received)}, ` +
        `but its parent expects ${visible(failure.expected)}`
      );
    case "max-depth-exceeded":
      return `asks for sub-authorizations at the depth cap, ${failure.limit}`;
    case "too-many-sub-authorizations":
      return `asks for more sub-authorizations than the cap allows, ${failure.limit}`;
    case "pending-unsupported":
      return "the contract requires sub-authorizations, which are not supported yet";
    case "contract-rejected":
      return "the contract rejected the authorization";
  }
}

/** A resolution failed. {@link failure} says how. */
export class ResolveError extends Nep641Error {
  readonly failure: ResolveFailure;

  constructor(failure: ResolveFailure) {
    // Top-level resolver first, as the reference prints it
    // (`resolver/error.rs:8`).
    const where = failure.node
      ? `${[failure.node.accountId, ...failure.node.path].reverse().join(" -> ")}: `
      : "";
    const why = failure.message === undefined ? "" : `: ${failure.message}`;
    super(where + describe(failure) + why);
    this.failure = failure;
  }
}
