/**
 * The NEP-641 signable envelope.
 *
 * Ported from `nep641/src/message.rs` in the Rust reference implementation.
 * Spec section: `OffchainMessage`.
 */

/**
 * A NEAR account ID.
 *
 * Not validated by this package. The Rust reference validates on Borsh
 * *de*serialization only (`near-account-id-2.6.0/src/borsh.rs:21-32`) and never
 * on the write path, so an invalid ID produces a hash rather than an error
 * there too. Validation would change which messages are hashable, so it is
 * left to the caller and to the resolving contract.
 */
export type AccountId = string;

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
 * formatted identically; helpers for that land with stage 2.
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
