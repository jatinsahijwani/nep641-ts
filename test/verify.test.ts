import { ed25519 } from "@noble/curves/ed25519.js";
import { hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import { parsePublicKey, parseSignature } from "../src/keys.js";
import { verifySignature } from "../src/verify.js";

import vectors from "./fixtures/access-key-vectors.json" with { type: "json" };

/** The signed vectors carry the prehash their signature covers. */
const signed = vectors.signed.map((vector) => ({
  ...vector,
  publicKey: parsePublicKey(vector.access_key),
  signature: parseSignature(vector.signature),
  prehash: hexToBytes(vector.prehash_hex),
}));

const ed25519Vector = signed.find((v) => v.curve === "ed25519")!;
const secp256k1Vector = signed.find((v) => v.curve === "secp256k1")!;

describe("verifying signatures the reference produced", () => {
  it.each(signed)("accepts $name", (vector) => {
    expect(
      verifySignature(vector.publicKey, vector.prehash, vector.signature),
    ).toBe(true);
  });

  it("rejects a signature over a different prehash", () => {
    for (const vector of signed) {
      const other = new Uint8Array(vector.prehash);
      other[0] = (other[0] as number) ^ 1;
      expect(verifySignature(vector.publicKey, other, vector.signature)).toBe(
        false,
      );
    }
  });

  it("rejects a signature with a flipped bit", () => {
    for (const vector of signed) {
      const bytes = new Uint8Array(vector.signature.bytes);
      bytes[0] = (bytes[0] as number) ^ 1;
      expect(
        verifySignature(vector.publicKey, vector.prehash, {
          curve: vector.signature.curve,
          bytes,
        }),
      ).toBe(false);
    }
  });

  it("rejects a signature under the wrong key", () => {
    expect(
      verifySignature(
        ed25519Vector.publicKey,
        ed25519Vector.prehash,
        signed.find(
          (v) => v.curve === "ed25519" && v.name !== ed25519Vector.name,
        )!.signature,
      ),
    ).toBe(false);
  });
});

describe("curve mismatch", () => {
  /**
   * `access_keys.rs:126-127`: the reference has no arm for a key and signature
   * on different curves and falls through to `false`. It does not try to
   * reinterpret the bytes.
   */
  it("rejects an ed25519 key with a secp256k1 signature", () => {
    expect(
      verifySignature(
        ed25519Vector.publicKey,
        ed25519Vector.prehash,
        secp256k1Vector.signature,
      ),
    ).toBe(false);
  });

  it("rejects a secp256k1 key with an ed25519 signature", () => {
    expect(
      verifySignature(
        secp256k1Vector.publicKey,
        secp256k1Vector.prehash,
        ed25519Vector.signature,
      ),
    ).toBe(false);
  });
});

describe("malformed inputs return false rather than throwing", () => {
  it("rejects a key of the wrong length", () => {
    expect(
      verifySignature(
        { curve: "ed25519", bytes: new Uint8Array(31) },
        ed25519Vector.prehash,
        ed25519Vector.signature,
      ),
    ).toBe(false);
  });

  it("rejects a signature of the wrong length", () => {
    expect(
      verifySignature(ed25519Vector.publicKey, ed25519Vector.prehash, {
        curve: "ed25519",
        bytes: new Uint8Array(63),
      }),
    ).toBe(false);
  });

  it("rejects an ed25519 key that is not on the curve", () => {
    // A `y` coordinate with no corresponding `x`. Decompression fails.
    const bytes = new Uint8Array(32).fill(0xff);
    expect(
      verifySignature(
        { curve: "ed25519", bytes },
        ed25519Vector.prehash,
        ed25519Vector.signature,
      ),
    ).toBe(false);
  });

  it("rejects a secp256k1 key that is not on the curve", () => {
    expect(
      verifySignature(
        { curve: "secp256k1", bytes: new Uint8Array(64) },
        secp256k1Vector.prehash,
        secp256k1Vector.signature,
      ),
    ).toBe(false);
  });
});

describe("secp256k1 rules the spec does not state", () => {
  /**
   * The 65th byte is a recovery id. Verification never recovers anything, but
   * the conversion at `access_keys.rs:120-122` still runs it through
   * `RecoveryId::from_byte` (`secp256k1.rs:322-333`), which rejects anything
   * above 3.
   */
  it("rejects a recovery byte outside 0..=3", () => {
    for (const recoveryId of [4, 5, 0xff]) {
      const bytes = new Uint8Array(secp256k1Vector.signature.bytes);
      bytes[64] = recoveryId;
      expect(
        verifySignature(secp256k1Vector.publicKey, secp256k1Vector.prehash, {
          curve: "secp256k1",
          bytes,
        }),
      ).toBe(false);
    }
  });

  it("accepts every recovery byte the signature actually carries", () => {
    // Sanity: the vectors' own recovery ids are in range, so the check above
    // is not passing for the wrong reason.
    for (const vector of signed.filter((v) => v.curve === "secp256k1")) {
      expect(vector.signature.bytes[64]).toBeLessThanOrEqual(3);
    }
  });

  /** `secp256k1.rs:22-25` accepts a 32-byte prehash and nothing else. */
  it("rejects a prehash that is not 32 bytes", () => {
    for (const length of [0, 31, 33, 64]) {
      expect(
        verifySignature(
          secp256k1Vector.publicKey,
          new Uint8Array(length),
          secp256k1Vector.signature,
        ),
      ).toBe(false);
    }
  });
});

/**
 * The reason this module spells out the ed25519 equation instead of calling
 * `ed25519.verify`. See `src/verify.ts` for the full comparison table.
 */
describe("ed25519 is cofactorless, as the reference is", () => {
  const torsion = vectors.verify_cases.find(
    (c) => c.name === "ed25519_torsion_public_key",
  )!;
  const blob = JSON.parse(torsion.authorization) as {
    msg: Record<string, unknown>;
    access_key: string;
    signature: string;
  };

  // The torsion case reuses the base message, so its prehash is the one the
  // first ed25519 vector already carries. Asserted rather than assumed, so a
  // change to the generator fails here instead of quietly testing nothing.
  it("shares its message with the first ed25519 vector", () => {
    expect(blob.msg["payload"]).toBe(ed25519Vector.msg.payload);
    expect(blob.msg["chain_id"]).toBe(ed25519Vector.msg.chain_id);
    expect(blob.msg["signer_id"]).toBe(ed25519Vector.msg.signer_id);
    expect(blob.msg["timestamp"]).toBe(ed25519Vector.msg.timestamp_rfc3339);
  });

  it("rejects the signature, matching the reference", () => {
    expect(torsion.verifies).toBe(false);
    expect(
      verifySignature(
        parsePublicKey(blob.access_key),
        ed25519Vector.prehash,
        parseSignature(blob.signature),
      ),
    ).toBe(false);
  });

  /**
   * The other half of the claim, and the whole point of the vector: the
   * obvious one-line port accepts this signature. If this expectation ever
   * flips, `@noble/curves` changed its equation and the comparison table in
   * `src/verify.ts` needs revisiting — it does not mean the port can be
   * simplified.
   */
  it("is accepted by the high-level cofactored verifier", () => {
    const key = parsePublicKey(blob.access_key);
    const signature = parseSignature(blob.signature);

    expect(
      ed25519.verify(signature.bytes, ed25519Vector.prehash, key.bytes, {
        zip215: true,
      }),
    ).toBe(true);
  });

  it("does not reject it merely for being a low-order key", () => {
    // `is_weak()` would be a much less interesting reason to reject.
    const key = parsePublicKey(blob.access_key);
    expect(ed25519.Point.fromBytes(key.bytes, true).isSmallOrder()).toBe(false);
  });
});
