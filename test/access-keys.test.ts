import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import type { AccessKeyAuthorization } from "../src/access-keys.js";
import {
  AuthorizationParseError,
  accessKeyAuthorizationPrehash,
  formatAccessKeyAuthorization,
  parseAccessKeyAuthorization,
  verifyAccessKeyAuthorization,
} from "../src/access-keys.js";
import { ParseCurveError, TimestampFormatError } from "../src/errors.js";
import { formatPublicKey, formatSignature } from "../src/keys.js";
import { nep413Recipient } from "../src/nep413.js";

import vectors from "./fixtures/access-key-vectors.json" with { type: "json" };

describe("parsing blobs the reference produced", () => {
  it.each(vectors.signed)("parses $name", (vector) => {
    const auth = parseAccessKeyAuthorization(vector.authorization);

    expect(auth.msg.chainId).toBe(vector.msg.chain_id);
    expect(auth.msg.signerId).toBe(vector.msg.signer_id);
    expect(auth.msg.path).toEqual(vector.msg.path);
    expect(auth.msg.timestamp).toBe(BigInt(vector.msg.timestamp_nanos));
    expect(auth.msg.payload).toBe(vector.msg.payload);

    expect(auth.via.schema).toBe("nep413");
    expect(auth.via.callbackUrl).toBe(vector.callback_url ?? undefined);

    expect(formatPublicKey(auth.accessKey)).toBe(vector.access_key);
    expect(formatSignature(auth.signature)).toBe(vector.signature);
  });

  /**
   * Byte-for-byte, including field order. JSON object order carries no
   * meaning, but matching serde's declaration order makes a blob produced here
   * diffable against one produced there.
   */
  it.each(vectors.signed)("re-serializes $name identically", (vector) => {
    expect(
      formatAccessKeyAuthorization(
        parseAccessKeyAuthorization(vector.authorization),
      ),
    ).toBe(vector.authorization);
  });
});

/**
 * The accept/reject boundary, measured rather than reasoned about. Each case
 * carries the verdict `serde_json::from_str::<AccessKeyAuthorization>` gave in
 * the reference.
 */
describe("the parse boundary", () => {
  it.each(vectors.parse_cases)("agrees on $name", (vector) => {
    let parsed = true;
    try {
      parseAccessKeyAuthorization(vector.blob);
    } catch (error) {
      // One class for every rejection, whatever the reason: "did it parse?" is
      // a single question to a resolver.
      expect(error).toBeInstanceOf(AuthorizationParseError);
      parsed = false;
    }

    expect(parsed).toBe(vector.parses);
  });

  /**
   * The three verdicts that are not what the structure suggests. Pulled out of
   * the sweep above so that the point survives, rather than being one row of
   * many.
   */
  it("rejects unknown fields only at the top level", () => {
    const verdict = (name: string) =>
      vectors.parse_cases.find((c) => c.name === name)!.parses;

    // `deny_unknown_fields` sits on AccessKeyAuthorization alone
    // (access_keys.rs:20-26); this is what stops a contract-defined blob
    // parsing as an access-key one.
    expect(verdict("unknown_top_level_field")).toBe(false);

    // Everything below that level is lenient.
    expect(verdict("unknown_field_in_msg")).toBe(true);
    expect(verdict("unknown_field_in_via")).toBe(true);
    expect(verdict("unknown_field_in_extra")).toBe(true);
  });

  it("requires extra even when it is empty", () => {
    // Adjacent tagging always writes the content field, so its absence is a
    // parse error rather than an empty body.
    const empty = vectors.parse_cases.find((c) => c.name === "extra_empty")!;
    const absent = vectors.parse_cases.find((c) => c.name === "extra_absent")!;

    expect(empty.parses).toBe(true);
    expect(absent.parses).toBe(false);
    expect(() => parseAccessKeyAuthorization(absent.blob)).toThrow(
      AuthorizationParseError,
    );
  });

  /**
   * The case that matters most: `JSON.parse` alone reads the signed payload
   * and discards the other, so without the check this blob also *verifies*.
   */
  it("rejects a repeated field even when the surviving value is signed", () => {
    const vector = vectors.parse_cases.find(
      (c) => c.name === "duplicate_payload",
    )!;
    expect(vector.parses).toBe(false);

    // What a parser built on JSON.parse would have gone on to verify.
    const collapsed = JSON.stringify(JSON.parse(vector.blob));
    expect(
      verifyAccessKeyAuthorization(parseAccessKeyAuthorization(collapsed)),
    ).toBe(true);

    expect(() => parseAccessKeyAuthorization(vector.blob)).toThrow(
      /duplicate field "payload" in msg/,
    );
  });

  /**
   * The same two objects in a different order get a different verdict. With
   * `schema` first the unknown field is skipped and the blob verifies; with
   * `extra` first serde has to read it, and refuses. Missing that is a false
   * accept, since the signature is genuine in both.
   */
  it.each(["number_out_of_range", "depth_over_limit"])(
    "rejects %s in extra only when extra comes first",
    (name) => {
      const find = (suffix: string) =>
        vectors.parse_cases.find((c) => c.name === `${name}_in_extra_${suffix}`)!
          .blob;

      expect(
        verifyAccessKeyAuthorization(
          parseAccessKeyAuthorization(find("after_schema")),
        ),
      ).toBe(true);
      expect(() => parseAccessKeyAuthorization(find("before_schema"))).toThrow(
        AuthorizationParseError,
      );
    },
  );

  it("is not confused by whitespace or by braces inside strings", () => {
    const vector = vectors.parse_cases.find((c) => c.name === "baseline")!;
    const blob = JSON.parse(vector.blob);
    blob.msg.payload = '{"payload":"a\\\\\"}","payload":[1,2]}';
    const spaced = JSON.stringify(blob, null, "\t");

    expect(parseAccessKeyAuthorization(spaced).msg.payload).toBe(
      blob.msg.payload,
    );
    expect(() =>
      parseAccessKeyAuthorization(
        spaced.replace('"payload"', '"payload" : "x" ,\r\n "payload"'),
      ),
    ).toThrow(/duplicate field "payload" in msg/);
  });

  /**
   * Not a generated vector, because it cannot be one: a Rust `&str` has no way
   * to hold this input.
   */
  it("rejects an unpaired surrogate that is not written as an escape", () => {
    const vector = vectors.parse_cases.find((c) => c.name === "baseline")!;
    expect(() =>
      parseAccessKeyAuthorization(vector.blob.replace("Hello", "\ud800")),
    ).toThrow(AuthorizationParseError);
  });

  it("keeps a contract-defined blob out", () => {
    const foreign = vectors.parse_cases.find(
      (c) => c.name === "contract_defined_blob",
    )!;
    expect(foreign.parses).toBe(false);
    expect(() => parseAccessKeyAuthorization(foreign.blob)).toThrow(
      AuthorizationParseError,
    );
  });

  it.each([
    ["unknown_curve", ParseCurveError],
    ["signature_wrong_length", ParseCurveError],
    ["timestamp_not_rfc3339", TimestampFormatError],
  ])("keeps the specific error for %s as the cause", (name, expected) => {
    const { blob } = vectors.parse_cases.find((c) => c.name === name)!;

    let thrown: unknown;
    try {
      parseAccessKeyAuthorization(blob);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AuthorizationParseError);
    expect((thrown as Error).cause).toBeInstanceOf(expected);
  });

  it("rejects input that is not JSON at all", () => {
    expect(() => parseAccessKeyAuthorization("not json")).toThrow(
      AuthorizationParseError,
    );
    expect(() => parseAccessKeyAuthorization("[]")).toThrow(
      AuthorizationParseError,
    );
    expect(() => parseAccessKeyAuthorization("null")).toThrow(
      AuthorizationParseError,
    );
  });
});

/**
 * Account IDs are validated on deserialization and nowhere else, which is
 * where the reference validates them too. The identifiers below are the ones
 * `near-account-id` tests itself with; the verdicts are the reference's.
 */
describe("account ID validation", () => {
  const baselineBlob = vectors.parse_cases.find(
    (c) => c.name === "baseline",
  )!.blob;

  /** The baseline blob with one account ID substituted. */
  const withAccountId = (candidate: string): string => {
    const blob = JSON.parse(baselineBlob) as {
      msg: Record<string, unknown>;
    };

    if (candidate.startsWith("path:")) {
      blob.msg["path"] = [candidate.slice("path:".length)];
    } else {
      blob.msg["signer_id"] = candidate;
    }

    return JSON.stringify(blob);
  };

  it.each(vectors.account_id_cases)("agrees on $account_id", (vector) => {
    let accepted = true;
    try {
      parseAccessKeyAuthorization(withAccountId(vector.account_id));
    } catch (error) {
      expect(error).toBeInstanceOf(AuthorizationParseError);
      accepted = false;
    }

    expect(accepted).toBe(vector.parses);
  });

  it("validates every element of the path, not just the signer", () => {
    const path = vectors.account_id_cases.filter((c) =>
      c.account_id.startsWith("path:"),
    );
    expect(path).toHaveLength(2);
    expect(path.find((c) => c.account_id === "path:ok.near")!.parses).toBe(true);
    expect(path.find((c) => c.account_id === "path:-bad")!.parses).toBe(false);
  });

  /**
   * Worth stating because it is the opposite of the write path: nothing
   * validates an account ID on the way out, here or in the reference, so an
   * invalid ID hashes rather than raising.
   */
  it("does not validate on the way out", () => {
    const auth = parseAccessKeyAuthorization(baselineBlob);
    const invalid = { ...auth, msg: { ...auth.msg, signerId: "NOT VALID" } };

    expect(() => formatAccessKeyAuthorization(invalid)).not.toThrow();
  });
});

describe("the wire mapping", () => {
  const baseline = () =>
    parseAccessKeyAuthorization(
      vectors.parse_cases.find((c) => c.name === "baseline")!.blob,
    );

  it("omits an empty path and writes a non-empty one", () => {
    const auth = baseline();
    expect(auth.msg.path).toEqual([]);
    expect(JSON.parse(formatAccessKeyAuthorization(auth))).not.toHaveProperty(
      "msg.path",
    );

    const deep = { ...auth, msg: { ...auth.msg, path: ["v1.signer"] } };
    expect(
      JSON.parse(formatAccessKeyAuthorization(deep)).msg.path,
    ).toEqual(["v1.signer"]);
  });

  it("always writes extra, empty or not", () => {
    const auth = baseline();
    expect(JSON.parse(formatAccessKeyAuthorization(auth)).via).toEqual({
      schema: "nep413",
      extra: {},
    });

    const withUrl = {
      ...auth,
      via: { schema: "nep413" as const, callbackUrl: "https://x/cb" },
    };
    expect(JSON.parse(formatAccessKeyAuthorization(withUrl)).via).toEqual({
      schema: "nep413",
      extra: { callback_url: "https://x/cb" },
    });
  });

  it("reads null as an absent callback URL", () => {
    const vector = vectors.parse_cases.find(
      (c) => c.name === "callback_url_null",
    )!;
    expect(vector.parses).toBe(true);
    expect(
      parseAccessKeyAuthorization(vector.blob).via.callbackUrl,
    ).toBeUndefined();
  });

  it("treats an absent path as an empty one", () => {
    const vector = vectors.parse_cases.find((c) => c.name === "path_absent")!;
    expect(vector.parses).toBe(true);
    expect(parseAccessKeyAuthorization(vector.blob).msg.path).toEqual([]);
  });
});

/**
 * End to end: parse the blob the reference emitted, rebuild the NEP-413
 * payload from it, take the prehash, and check the signature — with nothing
 * passed in from outside the blob.
 */
describe("verifying authorizations", () => {
  it.each(vectors.signed)("accepts $name", (vector) => {
    const auth = parseAccessKeyAuthorization(vector.authorization);

    expect(vector.verifies).toBe(true);
    expect(verifyAccessKeyAuthorization(auth)).toBe(true);
  });

  it.each(vectors.signed)(
    "recomputes the prehash for $name from the blob alone",
    (vector) => {
      const auth = parseAccessKeyAuthorization(vector.authorization);

      expect(bytesToHex(accessKeyAuthorizationPrehash(auth))).toBe(
        vector.prehash_hex,
      );
    },
  );

  /**
   * The negative sweep. Every one of these parses cleanly and must still fail
   * verification: curve mismatch in both directions, every tampered envelope
   * field, the two secp256k1 rules, and the four ed25519 strictness cases.
   */
  it.each(vectors.verify_cases)("rejects $name", (vector) => {
    const auth = parseAccessKeyAuthorization(vector.authorization);

    expect(vector.verifies).toBe(false);
    expect(verifyAccessKeyAuthorization(auth)).toBe(false);
  });

  /**
   * Tampering with any envelope field must break the signature, including the
   * ones NEP-413 has no place for. Those reach the signature only through the
   * nonce, which is the whole reason the nonce is the canonical hash.
   */
  it("rejects a change to any field of a valid authorization", () => {
    const vector = vectors.signed[0]!;
    const auth = parseAccessKeyAuthorization(vector.authorization);
    expect(verifyAccessKeyAuthorization(auth)).toBe(true);

    const mutations: AccessKeyAuthorization[] = [
      { ...auth, msg: { ...auth.msg, chainId: "testnet" } },
      { ...auth, msg: { ...auth.msg, signerId: "other.near" } },
      { ...auth, msg: { ...auth.msg, path: ["v1.signer"] } },
      { ...auth, msg: { ...auth.msg, timestamp: auth.msg.timestamp + 1n } },
      { ...auth, msg: { ...auth.msg, payload: "Goodbye, Near!" } },
      {
        ...auth,
        via: { schema: "nep413", callbackUrl: "https://evil.example/cb" },
      },
    ];

    for (const mutated of mutations) {
      expect(verifyAccessKeyAuthorization(mutated)).toBe(false);
    }
  });

  /**
   * A one-nanosecond change is invisible in the recipient string, which is
   * truncated to seconds, so it can only be caught through the nonce. This is
   * the case a port that built the recipient but forgot the nonce would pass.
   */
  it("catches a sub-second timestamp change the recipient cannot show", () => {
    const auth = parseAccessKeyAuthorization(vectors.signed[0]!.authorization);
    const shifted = {
      ...auth,
      msg: { ...auth.msg, timestamp: auth.msg.timestamp + 1n },
    };

    expect(nep413Recipient(auth.msg)).toBe(nep413Recipient(shifted.msg));
    expect(verifyAccessKeyAuthorization(shifted)).toBe(false);
  });
});
