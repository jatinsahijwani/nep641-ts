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

import { sha256 } from "@noble/hashes/sha2.js";
import { base64 } from "@scure/base";

import {
  MessageEncodingError,
  NEP413_PREFIX_TAG,
  serializeNep413PrehashPreimage,
} from "./codec/schema.js";
import { offchainMessageHash } from "./hash.js";
import type { OffchainMessage } from "./message.js";
import { Nep641Error } from "./errors.js";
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

export { NEP413_PREFIX_TAG };

/**
 * Compute the 32-byte prehash a NEP-413 signature actually covers.
 *
 * ```text
 * SHA-256( borsh( (u32 2147484061, payload) ) )
 * ```
 *
 * Ported from `Nep413::prehash` (`nep413/src/lib.rs:30-39`), and specified at
 * `nep-0413.md:115-121`.
 *
 * ## This is not the canonical message hash
 *
 * Two hash functions meet in this code path and they are easy to confuse,
 * because both produce 32 bytes and neither will ever complain:
 *
 * | | Function | Algorithm | Preimage |
 * | - | -------- | --------- | -------- |
 * | stage 1 | {@link offchainMessageHash} | **SHA3-256** | `DOMAIN_SEPARATOR ‖ borsh(msg)` |
 * | here | `nep413Prehash` | **SHA-256** | `borsh((tag, payload))` |
 *
 * They are chained, not alternatives: the canonical hash becomes the payload's
 * `nonce`, and this function then hashes the payload containing it. Swapping
 * one for the other produces a plausible 32-byte value and a signature no
 * wallet or contract will accept. The generated vectors carry both for every
 * case so the tests can assert they differ.
 *
 * (A third, Keccak-256, appears in `keys.ts` for secp256k1 implicit accounts.
 * It differs from SHA3-256 only in a padding byte.)
 *
 * @throws {MessageEncodingError} if `nonce` is not exactly 32 bytes.
 */
export function nep413Prehash(payload: Nep413Payload): Uint8Array {
  return sha256(serializeNep413PrehashPreimage(payload));
}

/**
 * Compute the prehash for an offchain message directly.
 *
 * A convenience for the common path — {@link toNep413Payload} followed by
 * {@link nep413Prehash} — which is what a wallet signs and a verifier
 * recomputes.
 */
export function offchainMessagePrehash(
  msg: OffchainMessage,
  callbackUrl?: string,
): Uint8Array {
  return nep413Prehash(toNep413Payload(msg, callbackUrl));
}

/** A NEP-413 payload could not be read from its JSON form. */
export class Nep413PayloadParseError extends Nep641Error {}

/**
 * Serialize a payload to the JSON form the reference emits.
 *
 * Two things about this wire form are worth stating, because neither is in the
 * NEP:
 *
 * - the field names are **camelCase** (`nep413/src/lib.rs:64`), unlike
 *   NEP-641's snake_case. The two standards simply differ; do not carry a
 *   convention across the boundary between them.
 * - `nonce` is **base64**, not hex (`serde_with::base64::Base64`,
 *   `nep413/src/lib.rs:72-73`). The NEP describes `nonce` as "the canonical
 *   hash of `msg`" (`nep-0641.md:330`) and never states its JSON encoding, and
 *   the spec writes every other hash as hex — so hex is the natural guess and
 *   it is wrong.
 *
 * `callbackUrl` is omitted when absent (`nep413/src/lib.rs:77-81`).
 *
 * @throws {MessageEncodingError} if `nonce` is not exactly 32 bytes.
 */
export function formatNep413Payload(payload: Nep413Payload): string {
  if (payload.nonce.length !== 32) {
    throw new MessageEncodingError(
      `nonce must be exactly 32 bytes, received ${payload.nonce.length}`,
    );
  }

  const wire: Record<string, unknown> = {
    message: payload.message,
    nonce: base64.encode(payload.nonce),
    recipient: payload.recipient,
  };
  if (payload.callbackUrl !== undefined) {
    wire["callbackUrl"] = payload.callbackUrl;
  }

  return JSON.stringify(wire);
}

/**
 * Read a payload from its JSON form.
 *
 * @throws {Nep413PayloadParseError} if the JSON is not a well-formed payload.
 */
export function parseNep413Payload(json: string): Nep413Payload {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (cause) {
    throw new Nep413PayloadParseError("payload is not valid JSON", { cause });
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Nep413PayloadParseError("payload must be an object");
  }
  const object = value as Record<string, unknown>;

  const string = (key: string): string => {
    const field = object[key];
    if (typeof field !== "string") {
      throw new Nep413PayloadParseError(`payload.${key} must be a string`);
    }
    return field;
  };

  let nonce: Uint8Array;
  try {
    nonce = base64.decode(string("nonce"));
  } catch (cause) {
    throw new Nep413PayloadParseError("payload.nonce is not valid base64", {
      cause,
    });
  }
  if (nonce.length !== 32) {
    throw new Nep413PayloadParseError(
      `payload.nonce must decode to 32 bytes, received ${nonce.length}`,
    );
  }

  const payload: Nep413Payload = {
    message: string("message"),
    nonce,
    recipient: string("recipient"),
  };

  const callbackUrl = object["callbackUrl"];
  if (callbackUrl !== undefined && callbackUrl !== null) {
    if (typeof callbackUrl !== "string") {
      throw new Nep413PayloadParseError("payload.callbackUrl must be a string");
    }
    payload.callbackUrl = callbackUrl;
  }

  return payload;
}
