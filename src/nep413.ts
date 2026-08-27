/**
 * The [NEP-413][nep413] payload an offchain message maps onto.
 *
 * NEP-641 does not invent a signing format. Under `"schema": "nep413"` an
 * `OffchainMessage` is projected deterministically onto the payload wallets
 * already sign, so an unmodified NEP-413 wallet can authorize a NEP-641
 * message without knowing NEP-641 exists.
 *
 * Ported from `nep641/src/message.rs:262-286` and
 * `nep413/src/lib.rs:57-116`. Spec section: `NEP-413 mapping`.
 *
 * [nep413]: https://github.com/near/NEPs/blob/master/neps/nep-0413.md
 */

import { offchainMessageHash } from "./hash.js";
import type { OffchainMessage } from "./message.js";
import { nanosToRfc3339, truncateSubseconds } from "./timestamp.js";

/**
 * A NEP-413 signing payload.
 *
 * Field names are camelCase here, as everywhere in this package; the wire form
 * is handled at the JSON boundary. Note that NEP-413's own JSON *is* camelCase
 * (`nep413/src/lib.rs:64`), unlike NEP-641's snake_case, so `callbackUrl`
 * happens to match on both sides. That is a coincidence of the two standards
 * rather than a rule, and it does not extend to the surrounding
 * `AccessKeyAuthorization`.
 */
export interface Nep413Payload {
  /**
   * The message shown to the user. Always {@link OffchainMessage.payload}
   * verbatim (`message.rs:283`).
   */
  message: string;

  /**
   * 32 bytes. Always the canonical hash of the whole offchain message
   * (`message.rs:271`), which is what binds every envelope field to the
   * signature even though a NEP-413 wallet treats this as opaque.
   *
   * This is a `Uint8Array` because Borsh writes it as raw bytes. Its JSON
   * encoding is **base64**, not hex — see `docs/SPEC-NOTES.md`.
   */
  nonce: Uint8Array;

  /**
   * `"<chain_id>: <signer_id>[ -> <id>]... @ <timestamp>"`.
   *
   * NEP-413 wallets render `message` and `recipient` and nothing else, since
   * `nonce` is an opaque hash. So the recipient is where the network, the
   * account, the delegation path and the signing time are put in front of the
   * user (`nep-0641.md:340`).
   */
  recipient: string;

  /**
   * Optional callback URL for browser wallets, taken from
   * `via.extra.callback_url`.
   *
   * Absent and present-but-empty are different signatures: the Borsh `Option`
   * writes one byte for the first and five for the second.
   */
  callbackUrl?: string;
}

/**
 * Build the `recipient` string for a message.
 *
 * The path is joined **bottom-up** — signer first, then each parent, ending at
 * the top-level resolver — so it reads as the delegation chain in the
 * direction authority flows. Ported from `message.rs:272-281`, where the
 * reference writes it as `once(&signer_id).chain(&path).join(" -> ")`.
 *
 * The timestamp is truncated to whole seconds, purely to keep wallet UIs
 * readable (`message.rs:279`). Nothing is lost: the full nanosecond value is
 * still bound to the signature through the `nonce`, which is the hash of the
 * untruncated message.
 *
 * The spec's own worked example (`nep-0641.md:337`) is reproduced by the
 * `nep413_payloads.spec_example` vector.
 */
export function nep413Recipient(msg: OffchainMessage): string {
  const chain = [msg.signerId, ...msg.path].join(" -> ");
  const at = nanosToRfc3339(truncateSubseconds(msg.timestamp));

  return `${msg.chainId}: ${chain} @ ${at}`;
}

/**
 * Project an offchain message onto its NEP-413 payload.
 *
 * Deterministic: the same message and callback URL always give the same
 * payload, which is what lets a verifier rebuild the payload from the blob and
 * check the signature without the wallet having sent it.
 *
 * Ported from `OffchainMessage::into_nep413_payload`
 * (`nep641/src/message.rs:262-286`).
 *
 * @param callbackUrl the value from `via.extra.callback_url`, if any. It is
 * part of the signed payload, so passing a different one — or omitting one
 * that was signed — produces a different prehash and a failed verification.
 * @throws {TimestampRangeError} if the timestamp cannot be encoded as a `u64`
 * of nanoseconds, which the `nonce` computation requires.
 */
export function toNep413Payload(
  msg: OffchainMessage,
  callbackUrl?: string,
): Nep413Payload {
  const payload: Nep413Payload = {
    // The actual authorized payload.
    message: msg.payload,
    // Binds the full message contents, including the fields NEP-413 has no
    // place for.
    nonce: offchainMessageHash(msg),
    recipient: nep413Recipient(msg),
  };

  if (callbackUrl !== undefined) {
    payload.callbackUrl = callbackUrl;
  }

  return payload;
}
