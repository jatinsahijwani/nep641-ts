/**
 * Rules of recursive resolution that no recording exercises, on a fake chain
 * built from recorded bodies. The verdicts here are this package's own, not
 * the reference's: `nested.test.ts` is where the two are compared.
 */

import { describe, expect, it } from "vitest";

import {
  type ResolveFailure,
  ResolveError,
  RpcResolver,
} from "../../src/index.js";

import { type FakeContract, fakeChain, graph, verdicts } from "./nested.js";

const P = "Hello, Near!";
const R = "contract.nep641-fixtures.testnet";
const S = "relay.nep641-fixtures.testnet";
const K = "nep641-fixtures.testnet";

/** K's key, signed for path [R]: a valid leaf one level down. */
const keyBlobUnderR: string = JSON.parse(
  graph("depth-1-key").authorization.slice("raw ".length),
).pending[0].authorization;

const ask = (
  pending: [account: string, authorization: string, expect?: string][],
  payload = P,
) => ({
  payload,
  pending: pending.map(([account_id, authorization, expect = P]) => ({
    account_id,
    authorization,
    expect,
  })),
});

/** Leaves for `leaf`, a panic for `panic`, and `cycle` asks itself again. */
const simple: FakeContract = (authorization) =>
  authorization === "leaf"
    ? { payload: P }
    : authorization === "cycle"
      ? ask([[R, "cycle"]])
      : "panic";

async function outcome(
  chain: ReturnType<typeof fakeChain>,
  limits: { maxDepth: number; maxSubAuthorizations: number },
  authorization: string,
  accountId = R,
): Promise<{ payload: string | null; failure: ResolveFailure | null }> {
  const resolver = await RpcResolver.create(chain.transport, limits);
  try {
    return {
      payload: await resolver.resolveAuth(accountId, authorization),
      failure: null,
    };
  } catch (error) {
    expect(error).toBeInstanceOf(ResolveError);
    return { payload: null, failure: (error as ResolveError).failure };
  }
}

describe("limits", () => {
  const never = async () => {
    throw new Error("no request should be made");
  };

  /** SPEC-NOTES #4, asserted: the reference's builder is in `limits`. */
  it.each(
    verdicts.limits.map((c) => ({
      ...c,
      caps: `depth ${c.max_depth}, count ${c.max_sub_authorizations}`,
    })),
  )(
    "$caps: the reference panics: $panics",
    async ({ max_depth, max_sub_authorizations, panics }) => {
      const created = RpcResolver.create(never, {
        maxDepth: max_depth,
        maxSubAuthorizations: max_sub_authorizations,
      });
      if (panics) {
        await expect(created).rejects.toThrow(RangeError);
      } else {
        await expect(created).rejects.toThrow("no request should be made");
      }
    },
  );

  it("covers the pairs the reference refuses, and some it accepts", () => {
    const refused = verdicts.limits.filter((c) => c.panics).length;
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThan(verdicts.limits.length);
  });

  it.each([
    [{ maxDepth: -1, maxSubAuthorizations: 0 }],
    [{ maxDepth: 0, maxSubAuthorizations: 1.5 }],
    [{ maxDepth: 0, maxSubAuthorizations: Number.POSITIVE_INFINITY }],
    [{ maxDepth: Number.NaN, maxSubAuthorizations: 1 }],
    [{ maxDepth: 0, maxSubAuthorizations: 2 ** 53 }],
    [{ maxDepth: "1" as unknown as number, maxSubAuthorizations: 1 }],
  ])("refuses %o before any request", async (limits) => {
    await expect(RpcResolver.create(never, limits)).rejects.toThrow(RangeError);
  });

  it("defaults both to zero, as the reference does", async () => {
    const chain = fakeChain({ contracts: { [R]: () => ask([[S, "leaf"]]) } });
    const resolver = await RpcResolver.create(chain.transport);
    expect([resolver.maxDepth, resolver.maxSubAuthorizations]).toEqual([0, 0]);
    const error = await resolver.resolveAuth(R, "x").catch((e) => e);
    expect((error as ResolveError).failure).toMatchObject({
      kind: "max-depth-exceeded",
      limit: 0,
      node: { accountId: R, path: [] },
    });
  });
});

describe("bounded work", () => {
  it.each([1, 5, 25])(
    "a cycle at caps of %i stops at the depth cap, within the request bound",
    async (cap) => {
      const chain = fakeChain({ contracts: { [R]: simple } });
      const { failure } = await outcome(
        chain,
        { maxDepth: cap, maxSubAuthorizations: cap },
        "cycle",
      );
      expect(failure).toMatchObject({ kind: "max-depth-exceeded", limit: cap });
      expect(failure!.node!.path).toHaveLength(cap);
      // One block, and at most two requests for each of 1 + cap nodes.
      const requests = chain.log.filter((e) => e.method !== "status").length;
      expect(requests).toBeLessThanOrEqual(1 + 2 * (1 + cap));
    },
  );

  it("refuses an oversized fan-out before resolving any of it", async () => {
    const wide = Array.from(
      { length: 1000 },
      () => [S, "leaf"] as [string, string],
    );
    const chain = fakeChain({
      contracts: { [R]: () => ask(wide), [S]: simple },
    });
    const { failure } = await outcome(
      chain,
      { maxDepth: 1, maxSubAuthorizations: 10 },
      "x",
    );
    expect(failure).toMatchObject({
      kind: "too-many-sub-authorizations",
      limit: 10,
    });
    expect(chain.log.filter((e) => e.accountId === S)).toEqual([]);
  });

  it("counts every entry over the whole graph, repeats included", async () => {
    // R asks S twice; each S asks one more: 2 + 2 = 4 entries.
    const contracts = {
      [R]: () =>
        ask([
          [S, "fan"],
          [S, "fan"],
        ]),
      [S]: (blob: string) =>
        blob === "fan" ? ask([[S, "leaf"]]) : simple(blob, []),
    };
    const at = (count: number) =>
      outcome(
        fakeChain({ contracts }),
        { maxDepth: 2, maxSubAuthorizations: count },
        "x",
      );
    expect((await at(4)).payload).toBe(P);
    expect((await at(3)).failure).toMatchObject({
      kind: "too-many-sub-authorizations",
    });
  });

  it("resolves identical entries separately, without reusing a result", async () => {
    const chain = fakeChain({
      contracts: {
        [R]: () =>
          ask([
            [S, "leaf"],
            [S, "leaf"],
          ]),
        [S]: simple,
      },
    });
    await outcome(chain, { maxDepth: 1, maxSubAuthorizations: 2 }, "x");
    const calls = chain.log.filter(
      (e) => e.accountId === S && e.method === "EXPERIMENTAL_call_function",
    );
    expect(calls).toHaveLength(2);
  });

  it("starts no request once the result is known", async () => {
    // S fails quickly. K answers later, asking for more, which nobody must
    // then go and resolve.
    const chain = fakeChain({
      contracts: {
        [R]: () =>
          ask([
            [S, "panic"],
            [K, "slow"],
          ]),
        [K]: () => ask([[S, "leaf"]]),
        [S]: simple,
      },
      delay: (_, account) => (account === K ? 20 : account === S ? 1 : 0),
    });
    const { failure } = await outcome(
      chain,
      { maxDepth: 2, maxSubAuthorizations: 3 },
      "x",
    );
    expect(failure).toMatchObject({ kind: "contract-rejected" });
    const seen = chain.log.length;
    await new Promise((done) => setTimeout(done, 60));
    expect(chain.log.length).toBe(seen);
    expect(chain.log.filter((e) => e.path?.[0] === K)).toEqual([]);
  });

  it("resolves siblings concurrently", async () => {
    const chain = fakeChain({
      contracts: {
        [R]: () =>
          ask([
            [S, "leaf"],
            [S, "leaf"],
            [S, "leaf"],
          ]),
        [S]: simple,
      },
      delay: () => 5,
    });
    await outcome(chain, { maxDepth: 1, maxSubAuthorizations: 3 }, "x");
    expect(chain.maxInFlight).toBeGreaterThan(2);
  });
});

/**
 * A key lookup that could not finish, on a node whose contract answered: the
 * key would have taken precedence and ended the branch, so whatever failed
 * after might not have. Classification only: the verdict is the reference's.
 */
describe("an unfinished key lookup is reported ahead of what it might have prevented", () => {
  const underK = (kContract: FakeContract) =>
    fakeChain({
      contracts: {
        [R]: () => ask([[K, keyBlobUnderR]]),
        [K]: kContract,
        [S]: simple,
      },
      keyDown: [K],
    });
  const limits = { maxDepth: 2, maxSubAuthorizations: 2 };

  it("ahead of a failure below the node", async () => {
    const { failure } = await outcome(
      underK(() => ask([[S, "panic"]])),
      limits,
      "x",
    );
    expect(failure).toMatchObject({
      category: "temporary",
      kind: "rpc-unavailable",
      node: { accountId: K, path: [R] },
      otherAttempt: {
        kind: "contract-rejected",
        node: { accountId: S, path: [K, R] },
      },
    });
  });

  it("ahead of the node's own payload mismatch", async () => {
    const { failure } = await outcome(
      underK(() => ({ payload: "other" })),
      limits,
      "x",
    );
    expect(failure).toMatchObject({
      kind: "rpc-unavailable",
      node: { accountId: K, path: [R] },
      otherAttempt: { kind: "expect-mismatch", received: "other" },
    });
  });

  it("ahead of a cap the node runs into", async () => {
    const { failure } = await outcome(
      underK(() => ask([[S, "leaf"]])),
      { maxDepth: 1, maxSubAuthorizations: 2 },
      "x",
    );
    expect(failure).toMatchObject({
      kind: "rpc-unavailable",
      otherAttempt: { kind: "max-depth-exceeded", limit: 1 },
    });
  });

  it("and does not change an accepted verdict", async () => {
    const { payload } = await outcome(
      underK(() => ask([[S, "leaf"]])),
      limits,
      "x",
    );
    expect(payload).toBe(P);
  });

  it("only for a lookup that could not finish", async () => {
    const chain = fakeChain({
      contracts: { [R]: () => ask([[S, "panic"]]), [S]: simple },
    });
    const { failure } = await outcome(chain, limits, "x");
    expect(failure).toMatchObject({
      kind: "contract-rejected",
      node: { accountId: S, path: [R] },
    });
  });
});
