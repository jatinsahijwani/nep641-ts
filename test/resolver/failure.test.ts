import { describe, expect, it } from "vitest";

import { Nep641Error } from "../../src/errors.js";
import { ResolveError } from "../../src/resolver/failure.js";

describe("ResolveError", () => {
  it("prints the path from the top-level resolver down", () => {
    const error = new ResolveError({
      category: "unclassified",
      kind: "contract-rejected",
      node: { accountId: "c.near", path: ["b.near", "a.near"] },
      message: "no",
    });
    expect(error).toBeInstanceOf(Nep641Error);
    expect(error.name).toBe("ResolveError");
    expect(error.message).toBe(
      "a.near -> b.near -> c.near: the contract rejected the authorization: no",
    );
  });

  it("has no path when the failure came before the walk", () => {
    const error = new ResolveError({
      category: "temporary",
      kind: "rpc-unavailable",
      node: null,
    });
    expect(error.message).toBe("the RPC endpoint is unavailable");
  });

  it("shows the difference between payloads that render alike", () => {
    const error = new ResolveError({
      category: "invalid-request",
      kind: "expect-mismatch",
      node: { accountId: "b.near", path: ["a.near"] },
      expected: "caf\u00e9",
      received: "cafe\u0301",
    });
    expect(error.message).toBe(
      'a.near -> b.near: resolved to "cafe\\u0301", ' +
        'but its parent expects "caf\\u00e9"',
    );
  });

  it("escapes astral characters as surrogate pairs and keeps ASCII", () => {
    const error = new ResolveError({
      category: "invalid-request",
      kind: "expect-mismatch",
      node: { accountId: "b.near", path: ["a.near"] },
      expected: '{"a":1}',
      received: "\u{1F600}",
    });
    expect(error.message).toBe(
      'a.near -> b.near: resolved to "\\ud83d\\ude00", ' +
        'but its parent expects "{\\"a\\":1}"',
    );
  });

  it("names the cap a node ran into", () => {
    const depth = new ResolveError({
      category: "invalid-request",
      kind: "max-depth-exceeded",
      node: { accountId: "a.near", path: [] },
      limit: 0,
    });
    expect(depth.message).toBe(
      "a.near: asks for sub-authorizations at the depth cap, 0",
    );
    const count = new ResolveError({
      category: "invalid-request",
      kind: "too-many-sub-authorizations",
      node: { accountId: "a.near", path: [] },
      limit: 2,
    });
    expect(count.message).toBe(
      "a.near: asks for more sub-authorizations than the cap allows, 2",
    );
  });
});
