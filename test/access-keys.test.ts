import { describe, expect, it } from "vitest";

import {
  AuthorizationParseError,
  formatAccessKeyAuthorization,
  parseAccessKeyAuthorization,
} from "../src/access-keys.js";
import { Nep641Error } from "../src/errors.js";
import { formatPublicKey, formatSignature } from "../src/keys.js";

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
      // Anything this package rejects must be rejected as a typed error, not
      // as a stray TypeError from touching a missing field.
      expect(error).toBeInstanceOf(Nep641Error);
      parsed = false;
    }

    expect(parsed).toBe(vector.parses);
  });

  /**
   * The three verdicts that are not what the structure suggests. Pulled out of
   * the sweep above so that the point survives, rather than being one row of
   * twenty-eight.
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

  it("keeps a contract-defined blob out", () => {
    const foreign = vectors.parse_cases.find(
      (c) => c.name === "contract_defined_blob",
    )!;
    expect(foreign.parses).toBe(false);
    expect(() => parseAccessKeyAuthorization(foreign.blob)).toThrow(
      AuthorizationParseError,
    );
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
      expect(error).toBeInstanceOf(Nep641Error);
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
