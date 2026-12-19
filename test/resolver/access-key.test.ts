import { describe, expect, it } from "vitest";

import { parseAccessKeyAuthorization } from "../../src/access-keys.js";
import {
  checkOffline,
  resolveAccessKey,
} from "../../src/resolver/access-key.js";
import { fetchFinalBlock } from "../../src/resolver/rpc.js";

import { type Exchange, altered, recording, replay } from "./replay.js";

const LOOKUP = "EXPERIMENTAL_view_access_key";

function offline(name: string, chainId = "testnet") {
  const { accountId, authorization } = recording(name);
  return checkOffline(authorization, chainId, { accountId, path: [] });
}

/** The whole access-key attempt, over recorded answers. */
async function attempt(name: string, exchanges?: Exchange[]) {
  const recorded = recording(name);
  const check = offline(name);
  if (!check.ok) {
    throw new Error("failed before any request");
  }
  const { transport, log, unexpected } = replay(
    exchanges ?? recorded.exchanges,
  );
  const block = await fetchFinalBlock(transport);
  if (!block.ok) {
    throw new Error("no block");
  }
  const result = await resolveAccessKey(check.auth, {
    transport,
    node: { accountId: recorded.accountId, path: [] },
    block: block.value,
  });
  expect(unexpected).toEqual([]);
  return { result, log };
}

const authorized = {
  ok: true,
  resolution: { payload: "Hello, Near!", pending: [] },
};

describe("checks that need no request", () => {
  it("passes a blob signed for this account", () => {
    expect(offline("full-access-key").ok).toBe(true);
  });

  it("tells a foreign blob from a failed check", () => {
    expect(offline("contract-leaf")).toMatchObject({
      failure: { kind: "not-access-key" },
    });
  });

  it.each([
    ["chain-id-mismatch", { expected: "testnet", received: "mainnet" }],
    ["signer-id-mismatch", { received: "nep641-fixtures.testnet" }],
    [
      "path-mismatch",
      { expected: [], received: ["contract.nep641-fixtures.testnet"] },
    ],
    ["invalid-signature", {}],
  ])("reports %s", (kind, details) => {
    expect(offline(kind)).toMatchObject({
      ok: false,
      failure: { category: "invalid-request", kind, ...details },
    });
  });

  /** The reference's order: chain, signer, path, signature. */
  it("reports the first failure only", () => {
    expect(offline("signer-id-mismatch", "mainnet")).toMatchObject({
      failure: { kind: "chain-id-mismatch" },
    });
  });

  /** A path at depth two, which is where a reversed comparison would show. */
  it("compares the path bottom-up", () => {
    const blob = recording("path-mismatch").authorization;
    const { signerId, path } = parseAccessKeyAuthorization(blob).msg;
    const node = { accountId: signerId, path };
    expect(checkOffline(blob, "testnet", node).ok).toBe(true);

    const deeper = { accountId: signerId, path: [...path, "top.testnet"] };
    expect(checkOffline(blob, "testnet", deeper)).toMatchObject({
      failure: { kind: "path-mismatch" },
    });
  });
});

describe("checks against the pinned block", () => {
  it.each([
    "full-access-key",
    "gas-key-full-access",
    "key-before-rotation",
    "implicit-account",
    "key-over-contract",
  ])("authorizes %s", async (name) => {
    expect((await attempt(name)).result).toEqual(authorized);
  });

  it.each([
    ["function-call-key", "key-not-full-access"],
    ["gas-key-function-call", "key-not-full-access"],
    ["key-absent", "key-absent"],
    ["key-after-rotation", "key-absent"],
    ["account-not-found", "account-not-found"],
    ["implicit-account-of-another-key", "account-not-found"],
  ])("refuses %s", async (name, kind) => {
    const { accessKey } = parseAccessKeyAuthorization(
      recording(name).authorization,
    );
    expect((await attempt(name)).result).toMatchObject({
      ok: false,
      failure: { category: "account", kind, accessKey },
    });
  });

  it("refuses a message from the future, without a lookup", async () => {
    const { result, log } = await attempt("timestamp-in-future");
    expect(result).toMatchObject({
      failure: { category: "invalid-request", kind: "timestamp-in-future" },
    });
    expect(log).not.toContain(LOOKUP);
  });

  /** `>` and not `>=` (`resolver/access_keys.rs:72`), to the nanosecond. */
  it.each([
    [0n, true],
    [1n, false],
  ])("compares timestamps exactly (block %s ns behind)", async (lag, ok) => {
    const recorded = recording("full-access-key");
    const { timestamp } = parseAccessKeyAuthorization(
      recorded.authorization,
    ).msg;
    const exchanges = altered(recorded.exchanges, "block", (response) => ({
      ...response,
      body: response.body.replace(
        /"timestamp_nanosec":"\d+"/,
        `"timestamp_nanosec":"${timestamp - lag}"`,
      ),
    }));
    expect((await attempt("full-access-key", exchanges)).result.ok).toBe(ok);
  });

  it("does not guess at a permission it has never heard of", async () => {
    const exchanges = altered(
      recording("full-access-key").exchanges,
      LOOKUP,
      (response) => ({
        ...response,
        body: response.body.replace('"FullAccess"', '"AlmostFullAccess"'),
      }),
    );
    const { result } = await attempt("full-access-key", exchanges);
    expect(result).toMatchObject({
      failure: { category: "temporary", kind: "rpc-rejected" },
    });
  });
});

/**
 * Derived from real responses by changing only the block hash: a healthy node
 * never answers for the wrong block.
 */
describe("an answer about another block", () => {
  const other = "11111111111111111111111111111111";

  it.each(["full-access-key", "implicit-account", "key-absent"])(
    "is not believed for %s",
    async (name) => {
      const { exchanges, blockHash } = recording(name);
      const stale = altered(exchanges, LOOKUP, (response) => ({
        ...response,
        body: response.body.replace(blockHash, other),
      }));
      expect((await attempt(name, stale)).result).toMatchObject({
        ok: false,
        failure: {
          category: "temporary",
          kind: "block-mismatch",
          requested: blockHash,
          received: other,
        },
      });
    },
  );

  /** The one error that would otherwise accept. */
  it("is not believed when the error names no block at all", async () => {
    const { exchanges, blockHash } = recording("implicit-account");
    const silent = altered(exchanges, LOOKUP, (response) => ({
      ...response,
      body: response.body.replace(`"block_hash":"${blockHash}",`, ""),
    }));
    expect((await attempt("implicit-account", silent)).result).toMatchObject({
      ok: false,
      failure: { kind: "block-mismatch", received: null },
    });
  });
});
