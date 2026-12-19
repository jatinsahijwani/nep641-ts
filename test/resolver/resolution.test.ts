import { hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import {
  ResolutionParseError,
  parseAuthorizationResolution,
} from "../../src/resolver/resolution.js";

import vectors from "../fixtures/resolution-vectors.json" with { type: "json" };

/** The reference accepts these and this package does not. See SPEC-NOTES. */
const STRICTER = ["array", "entry_array", "invalid_utf8_in_ignored_value"];

interface Case {
  name: string;
  bytes_hex: string;
  resolution: {
    payload: string;
    pending?: { account_id: string; authorization: string; expect: string }[];
  } | null;
}

/** Whether each return value reads as a resolution, as measured in Rust. */
describe("the resolution boundary", () => {
  it.each(vectors.resolution_cases as Case[])(
    "agrees on $name",
    ({ name, bytes_hex, resolution }) => {
      const parse = () => parseAuthorizationResolution(hexToBytes(bytes_hex));

      if (resolution === null || STRICTER.includes(name)) {
        expect(parse).toThrow(ResolutionParseError);
        return;
      }
      expect(parse()).toEqual({
        payload: resolution.payload,
        pending: (resolution.pending ?? []).map((entry) => ({
          accountId: entry.account_id,
          authorization: entry.authorization,
          expect: entry.expect,
        })),
      });
    },
  );

  it("is stricter only where the reference accepts", () => {
    const stricter = vectors.resolution_cases.filter(({ name }) =>
      STRICTER.includes(name),
    );
    expect(stricter).toHaveLength(STRICTER.length);
    expect(stricter.every(({ resolution }) => resolution !== null)).toBe(true);
  });
});
