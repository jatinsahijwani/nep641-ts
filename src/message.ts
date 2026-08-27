/**
 * The NEP-641 signable envelope.
 *
 * Ported from `nep641/src/message.rs` in the Rust reference implementation.
 * Spec section: `OffchainMessage`.
 */

/**
 * A NEAR account ID.
 *
 * Not validated by the type, and not validated on the way *out*. The Rust
 * reference validates on **de**serialization only — Borsh at
 * `near-account-id-2.6.0/src/borsh.rs:21-32`, JSON at `src/serde.rs` — and
 * never on the write path, so an invalid ID produces a hash there rather than
 * an error. Validation on the write path would change which messages are
 * hashable, so it is left to the caller and to the resolving contract.
 *
 * Reading an authorization blob is the one place the reference *does* check,
 * so {@link assertValidAccountId} runs at that boundary and nowhere else. See
 * `src/access-keys.ts`.
 */
export type AccountId = string;

/** Shortest valid account ID (`near-account-id-2.6.0/src/validation.rs:4`). */
export const ACCOUNT_ID_MIN_LENGTH = 2;

/** Longest valid account ID (`near-account-id-2.6.0/src/validation.rs:6`). */
export const ACCOUNT_ID_MAX_LENGTH = 64;

/**
 * Whether `value` is a well-formed NEAR account ID.
 *
 * A direct port of `validate()`
 * (`near-account-id-2.6.0/src/validation.rs:43-95`), which the crate documents
 * as equivalent to
 * `/^(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/` but implements
 * as a character scan to avoid compiling a regex. The scan is ported rather
 * than the regex so it can be read against the original line by line.
 *
 * In short: 2 to 64 bytes of lowercase alphanumerics and the separators `-`,
 * `_` and `.`, with no separator first, last, or adjacent to another. Note
 * that uppercase is invalid, not merely discouraged.
 *
 * Checked against the 48 identifiers `near-account-id` tests itself with,
 * carried in the generated `account_id_cases` vectors.
 */
export function isValidAccountId(value: string): boolean {
  // The reference measures UTF-8 bytes. Only ASCII survives the character
  // scan below, so the two lengths agree for anything that could pass; for
  // anything else the verdict is the same either way, only the reason differs.
  const length = new TextEncoder().encode(value).length;
  if (length < ACCOUNT_ID_MIN_LENGTH || length > ACCOUNT_ID_MAX_LENGTH) {
    return false;
  }

  // "We can safely assume that last char was a separator" — validation.rs:59.
  // This is what rules out a leading separator without a special case.
  let lastCharIsSeparator = true;

  for (const character of value) {
    let currentCharIsSeparator: boolean;
    if (
      (character >= "a" && character <= "z") ||
      (character >= "0" && character <= "9")
    ) {
      currentCharIsSeparator = false;
    } else if (character === "-" || character === "_" || character === ".") {
      currentCharIsSeparator = true;
    } else {
      return false;
    }

    if (currentCharIsSeparator && lastCharIsSeparator) {
      return false;
    }
    lastCharIsSeparator = currentCharIsSeparator;
  }

  // A trailing separator.
  return !lastCharIsSeparator;
}

/**
 * A signable offchain message.
 *
 * A signature-based resolver MUST verify a signature over the **entire**
 * message, including every field. Each field exists to close a replay vector,
 * documented per field below.
 *
 * Field names are camelCase here and snake_case on the JSON wire; the mapping
 * is explicit and lives at the JSON boundary rather than being implicit in
 * these types.
 */
export interface OffchainMessage {
  /**
   * Chain ID, for example `mainnet`.
   *
   * Closes cross-network replay: a testnet-signed authorization fails on
   * mainnet. The verifying contract panics if it does not match its own chain.
   */
  chainId: string;

  /**
   * The account this message authorizes for.
   *
   * Closes cross-account replay: an envelope for one account fails on another
   * controlled by the same credential. The verifying contract panics if it does
   * not match `env::current_account_id()`.
   */
  signerId: AccountId;

  /**
   * Path to the top-level resolver, oriented **bottom-up**: the direct parent
   * first, the top-level resolver last. An empty path means this message is a
   * top-level authorization.
   *
   * Closes cross-context replay: a delegate's signature commits to its exact
   * chain of parents, so a signature collected under one multisig cannot be
   * replayed top-level or under a different one.
   *
   * This single orientation is used everywhere in this package — in this type,
   * in memory during resolution, and on the wire — and resolution descends by
   * prepending. The Rust reference instead holds the path reversed internally
   * and flips it on serialization; both emit identical bytes. See
   * `docs/SPEC-NOTES.md#path-orientation-the-rev_path-trap`, because getting
   * this wrong is invisible until depth 2.
   */
  path: AccountId[];

  /**
   * UNIX timestamp at the time of signing, in **nanoseconds**.
   *
   * The verifying contract panics if this is later than the current block
   * timestamp, which stops a fresh authorization being resolved against chain
   * state from before it was signed — where a revoked key or a removed member
   * was still active — whether by a malicious caller pinning an old block or by
   * an RPC endpoint lagging the tip of the network.
   *
   * Clients should set this roughly 60 seconds early to absorb clock skew and
   * block-time lag.
   *
   * This is nanoseconds, not the RFC-3339 string used on the JSON wire and not
   * the whole-second value used in the NEP-413 `recipient`. See
   * `./timestamp.ts`.
   */
  timestamp: bigint;

  /**
   * The authorized payload.
   *
   * Opaque to the protocol. dApps are recommended to use {@link JsonPayload}
   * for human-readable rendering across wallets.
   */
  payload: string;
}

/**
 * The recommended domain-separated JSON structure for
 * {@link OffchainMessage.payload}.
 *
 * Since a dApp accepts only payloads it issued byte for byte, putting `domain`
 * and `action` inside the payload bytes rules out cross-dApp and cross-action
 * replay. Policy-driven resolvers such as multisigs with per-action thresholds
 * may parse this to route policies.
 *
 * The Rust reference serializes this as **pretty-printed** JSON for
 * readability (`nep641/src/message.rs:333-339`). Since the payload is compared
 * byte for byte, a payload built here and a payload built there must be
 * formatted identically, character for character.
 *
 * Helpers for that have **not** landed yet. `JSON.stringify(value, null, 2)`
 * and `serde_json::to_string_pretty` agree on the easy cases and are not
 * guaranteed to agree on escaping, non-ASCII text or control characters, and
 * that has to be measured against generated vectors rather than assumed. Until
 * it is, this type describes the structure without claiming its formatting is
 * interoperable. Stage 3; see
 * `docs/SPEC-NOTES.md#jsonpayload-formatting-has-not-been-ported-yet`.
 */
export interface JsonPayload {
  /** dApp or protocol domain, for example `near.com` or `Near MPC`. */
  domain: string;
  /** Action taken on the dApp or protocol, for example `Login` or `Sign`. */
  action: string;
  /** dApp-specific message: plain text or JSON, may carry nonces or deadlines. */
  msg: string;
}

/**
 * Whether this message is a top-level authorization, i.e. has an empty path.
 *
 * Ported from `nep641/src/message.rs:120-123`.
 */
export function isTopLevel(msg: OffchainMessage): boolean {
  return msg.path.length === 0;
}

/**
 * How many hops away the top-level resolver is.
 *
 * Zero for a top-level authorization. Ported from
 * `nep641/src/message.rs:152-155`.
 */
export function depth(msg: OffchainMessage): number {
  return msg.path.length;
}

/**
 * The top-level resolver account ID this message authorizes a payload for.
 *
 * The **last** path element, since the path is bottom-up, or `signerId` when
 * the path is empty. Ported from `nep641/src/message.rs:184-190`.
 */
export function topLevelId(msg: OffchainMessage): AccountId {
  return msg.path.length === 0
    ? msg.signerId
    : (msg.path[msg.path.length - 1] as AccountId);
}
