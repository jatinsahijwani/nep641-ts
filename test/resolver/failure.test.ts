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
});
