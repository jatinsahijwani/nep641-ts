import { hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import { offchainMessageHash } from "../src/hash.js";
import type { OffchainMessage } from "../src/message.js";
import {
  NEP413_PREFIX_TAG,
  nep413Prehash,
  nep413Recipient,
  Nep413PayloadParseError,
  formatNep413Payload,
  offchainMessagePrehash,
  parseNep413Payload,
  toNep413Payload,
} from "../src/nep413.js";
import { serializeNep413PrehashPreimage } from "../src/codec/schema.js";
import { MessageEncodingError } from "../src/codec/schema.js";
import { bytesToHex } from "@noble/hashes/utils.js";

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

describe("the prefix tag", () => {
  /**
   * `2^31 + 413`, derived at `nep461/src/lib.rs:7` and asserted by the
   * reference's own doctest at `nep413/src/lib.rs:52`. The fixture carries the
   * reference's value so this is a comparison, not a restatement.
   */
  it("is the value the reference computes", () => {
    expect(NEP413_PREFIX_TAG).toBe(2_147_484_061);
    expect(NEP413_PREFIX_TAG).toBe(2 ** 31 + 413);
    expect(NEP413_PREFIX_TAG).toBe(vectors.nep413_prefix_tag);
  });

  /**
   * Its purpose: a NEAR transaction starts with a u32 byte length for
   * signer_id, so a leading length of two billion makes the signed bytes an
   * unusable transaction (`nep-0413.md:37`). This checks the four bytes really
   * do lead the preimage, little-endian.
   */
  it("leads the preimage as a little-endian u32", () => {
    const vector = vectors.nep413_payloads[0]!;
    const preimage = hexToBytes(vector.prehash_preimage_hex);

    // 2147484061 == 0x8000019d, little-endian.
    expect(bytesToHex(preimage.subarray(0, 4))).toBe("9d010080");
    expect(NEP413_PREFIX_TAG.toString(16)).toBe("8000019d");
  });
});

describe("the prehash", () => {
  it.each(vectors.nep413_payloads)("hashes $name", (vector) => {
    const payload = toNep413Payload(
      message(vector.msg),
      vector.callback_url ?? undefined,
    );

    expect(bytesToHex(serializeNep413PrehashPreimage(payload))).toBe(
      vector.prehash_preimage_hex,
    );
    expect(bytesToHex(nep413Prehash(payload))).toBe(vector.prehash_hex);
  });

  it("matches the prehash the signed vectors were signed over", () => {
    for (const vector of vectors.signed) {
      expect(
        bytesToHex(
          offchainMessagePrehash(
            message(vector.msg),
            vector.callback_url ?? undefined,
          ),
        ),
      ).toBe(vector.prehash_hex);
    }
  });

  /**
   * The failure this module is arranged to prevent. SHA-256 and SHA3-256 both
   * return 32 bytes and neither complains, so conflating them is silent — the
   * only symptom is a signature nobody accepts.
   */
  it("is never the canonical message hash", () => {
    for (const vector of vectors.nep413_payloads) {
      expect(vector.prehash_hex).not.toBe(vector.offchain_message_hash_hex);

      const msg = message(vector.msg);
      expect(offchainMessagePrehash(msg)).not.toEqual(offchainMessageHash(msg));
    }
  });

  it("rejects a nonce that is not 32 bytes", () => {
    const payload = toNep413Payload(message(vectors.nep413_payloads[0]!.msg));

    expect(() =>
      nep413Prehash({ ...payload, nonce: new Uint8Array(31) }),
    ).toThrow(MessageEncodingError);
  });
});

describe("the borsh preimage", () => {
  const base = () =>
    toNep413Payload(
      message(vectors.nep413_payloads.find((v) => v.name === "path_empty")!.msg),
    );

  /** `nonce` is `[u8; 32]`, so it contributes no count prefix. */
  it("writes the nonce as 32 raw bytes", () => {
    const payload = base();
    const preimage = serializeNep413PrehashPreimage(payload);

    // 4 tag + 4 message length + message bytes, then the nonce.
    const start = 4 + 4 + payload.message.length;
    expect(bytesToHex(preimage.subarray(start, start + 32))).toBe(
      bytesToHex(payload.nonce),
    );
  });

  it("writes an absent callback URL as one byte and an empty one as five", () => {
    const payload = base();
    const absent = serializeNep413PrehashPreimage(payload);
    const empty = serializeNep413PrehashPreimage({
      ...payload,
      callbackUrl: "",
    });

    expect(empty.length - absent.length).toBe(4);
    expect(bytesToHex(absent.subarray(-1))).toBe("00");
    expect(bytesToHex(empty.subarray(-5))).toBe("0100000000");
    expect(nep413Prehash(payload)).not.toEqual(
      nep413Prehash({ ...payload, callbackUrl: "" }),
    );
  });
});

/**
 * NEP-413's own JSON, which is not NEP-641's. Both encodings in this file are
 * places where the natural guess is wrong.
 */
describe("the payload JSON form", () => {
  it.each(vectors.nep413_payloads)("serializes $name", (vector) => {
    const payload = toNep413Payload(
      message(vector.msg),
      vector.callback_url ?? undefined,
    );

    expect(formatNep413Payload(payload)).toBe(vector.payload_json);
  });

  it.each(vectors.nep413_payloads)("round-trips $name", (vector) => {
    expect(formatNep413Payload(parseNep413Payload(vector.payload_json))).toBe(
      vector.payload_json,
    );
  });

  /**
   * The nonce is base64, not hex. The NEP never says so, and every other hash
   * in the spec is written as hex, so hex is the natural guess — and it
   * produces a payload no resolver will read.
   */
  it("encodes the nonce as base64, not hex", () => {
    const vector = vectors.nep413_payloads[0]!;
    const parsed = JSON.parse(vector.payload_json) as { nonce: string };

    expect(parsed.nonce).not.toBe(vector.nonce_hex);
    expect(parsed.nonce).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(bytesToHex(parseNep413Payload(vector.payload_json).nonce)).toBe(
      vector.nonce_hex,
    );
  });

  /** camelCase here, snake_case in the surrounding NEP-641 blob. */
  it("uses camelCase field names, unlike NEP-641", () => {
    const vector = vectors.nep413_payloads.find(
      (v) => v.callback_url !== null,
    )!;

    expect(JSON.parse(vector.payload_json)).toHaveProperty("callbackUrl");
    expect(JSON.parse(vector.payload_json)).not.toHaveProperty("callback_url");
  });

  it("omits callbackUrl when absent", () => {
    const vector = vectors.nep413_payloads.find(
      (v) => v.name === "no_callback_url",
    )!;
    expect(JSON.parse(vector.payload_json)).not.toHaveProperty("callbackUrl");
  });

  it("rejects a malformed payload", () => {
    expect(() => parseNep413Payload("not json")).toThrow(
      Nep413PayloadParseError,
    );
    expect(() => parseNep413Payload('{"message":"a"}')).toThrow(
      Nep413PayloadParseError,
    );
    expect(() =>
      parseNep413Payload('{"message":"a","nonce":"AAAA","recipient":"b"}'),
    ).toThrow(Nep413PayloadParseError);
  });
});
