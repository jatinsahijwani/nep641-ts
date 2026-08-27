import { hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import { offchainMessageHash } from "../src/hash.js";
import type { OffchainMessage } from "../src/message.js";
import { nep413Recipient, toNep413Payload } from "../src/nep413.js";

import vectors from "./fixtures/access-key-vectors.json" with { type: "json" };

const message = (vector: {
  chain_id: string;
  signer_id: string;
  path: string[];
  timestamp_nanos: string;
  payload: string;
}): OffchainMessage => ({
  chainId: vector.chain_id,
  signerId: vector.signer_id,
  path: vector.path,
  timestamp: BigInt(vector.timestamp_nanos),
  payload: vector.payload,
});

describe("the NEP-413 mapping", () => {
  it.each(vectors.nep413_payloads)("maps $name", (vector) => {
    const payload = toNep413Payload(
      message(vector.msg),
      vector.callback_url ?? undefined,
    );

    expect(payload.message).toBe(vector.message);
    expect(payload.recipient).toBe(vector.recipient);
    expect(payload.nonce).toEqual(hexToBytes(vector.nonce_hex));
    expect(payload.callbackUrl).toBe(vector.callback_url ?? undefined);
  });

  /**
   * The mapping's whole reason for existing: a NEP-413 wallet sees only
   * `message` and `recipient`, so everything else has to reach the signature
   * through the `nonce`. Asserted here rather than assumed, exactly as the
   * stage-1 fixture does for its own vectors.
   */
  it("uses the canonical message hash as the nonce", () => {
    for (const vector of vectors.nep413_payloads) {
      const msg = message(vector.msg);
      expect(toNep413Payload(msg).nonce).toEqual(offchainMessageHash(msg));
      expect(vector.nonce_hex).toBe(vector.offchain_message_hash_hex);
    }
  });
});

describe("the recipient string", () => {
  /** The worked example printed in the NEP, `nep-0641.md:337`. */
  it("reproduces the spec's own example", () => {
    const msg: OffchainMessage = {
      chainId: "mainnet",
      signerId: "extension.near",
      path: ["wallet.near", "v1.signer"],
      timestamp: 1_785_914_880_123_456_789n,
      payload: "Hello, Near!",
    };

    expect(nep413Recipient(msg)).toBe(
      "mainnet: extension.near -> wallet.near -> v1.signer @ 2026-08-05T07:28:00Z",
    );
  });

  it("names the signer alone when the path is empty", () => {
    const vector = vectors.nep413_payloads.find((v) => v.name === "path_empty")!;
    expect(vector.recipient).toBe("mainnet: wallet.near @ 2026-08-05T07:28:00Z");
    expect(nep413Recipient(message(vector.msg))).toBe(vector.recipient);
  });

  /**
   * The path is bottom-up: the signer, then its parent, ending at the
   * top-level resolver. Reversing it produces a plausible string that no
   * contract will match, and the error is invisible at depth 0 and 1 where a
   * path is its own reverse.
   */
  it("joins the path bottom-up, after the signer", () => {
    const vector = vectors.nep413_payloads.find((v) => v.name === "path_deep")!;
    expect(nep413Recipient(message(vector.msg))).toBe(
      "mainnet: leaf.near -> a.near -> b.near -> c.near -> top.near @ 2026-08-05T07:28:00Z",
    );

    const reversed = message(vector.msg);
    expect(
      nep413Recipient({ ...reversed, path: [...reversed.path].reverse() }),
    ).not.toBe(vector.recipient);
  });

  /**
   * Truncation is cosmetic and lossless in the only sense that matters: the
   * full-precision timestamp is still bound through the nonce, so two messages
   * differing below the second have the same recipient and different nonces.
   */
  it("truncates the timestamp to whole seconds", () => {
    const base: OffchainMessage = {
      chainId: "mainnet",
      signerId: "wallet.near",
      path: [],
      timestamp: 1_785_914_880_123_456_789n,
      payload: "Hello, Near!",
    };
    const rounder = { ...base, timestamp: 1_785_914_880_000_000_000n };

    expect(nep413Recipient(base)).toBe(nep413Recipient(rounder));
    expect(nep413Recipient(base)).toMatch(/@ 2026-08-05T07:28:00Z$/);
    expect(toNep413Payload(base).nonce).not.toEqual(
      toNep413Payload(rounder).nonce,
    );
  });
});

describe("the callback URL", () => {
  /**
   * Absent and present-but-empty are different payloads, and so different
   * signatures. Passing `""` where the wallet signed nothing fails
   * verification.
   */
  it("distinguishes absent from present-but-empty", () => {
    const msg = message(
      vectors.nep413_payloads.find((v) => v.name === "path_empty")!.msg,
    );

    expect(toNep413Payload(msg).callbackUrl).toBeUndefined();
    expect(toNep413Payload(msg, "").callbackUrl).toBe("");
    expect("callbackUrl" in toNep413Payload(msg)).toBe(false);
  });

  it("does not affect the nonce or the recipient", () => {
    // The callback URL is metadata about the signing ceremony, not part of the
    // authorized message, so it sits outside the canonical hash.
    const msg = message(
      vectors.nep413_payloads.find((v) => v.name === "path_empty")!.msg,
    );
    const plain = toNep413Payload(msg);
    const withUrl = toNep413Payload(msg, "https://wallet.example/cb");

    expect(withUrl.nonce).toEqual(plain.nonce);
    expect(withUrl.recipient).toBe(plain.recipient);
  });
});
