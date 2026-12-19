import { describe, expect, it } from "vitest";

import {
  type PinnedBlock,
  fetchChainId,
  fetchFinalBlock,
  viewAccessKey,
} from "../../src/resolver/rpc.js";
import type {
  RpcResponse,
  RpcTransport,
} from "../../src/resolver/transport.js";

import errors from "../fixtures/testnet/errors.json" with { type: "json" };
import { recording, recordings, replay } from "./replay.js";

const BLOCK: PinnedBlock = { hash: "pinned", timestamp: 0n };

const answering =
  (response: RpcResponse): RpcTransport =>
  async () =>
    response;

/** Any state lookup will do: they share all of their classification. */
async function failureOf(response: RpcResponse, block = BLOCK) {
  const view = await viewAccessKey(answering(response), "a.near", "k", block);
  if (view.ok) {
    throw new Error("expected a failure");
  }
  return view.failure;
}

describe("block and chain ID", () => {
  const { transport } = replay(recording("no-contract").exchanges);

  it("reads the chain ID from the node", async () => {
    expect(await fetchChainId(transport)).toEqual({
      ok: true,
      value: "testnet",
    });
  });

  it("reads the block timestamp without losing precision", async () => {
    const recorded = recording("no-contract");
    const body = recorded.exchanges[1]!.body;
    const digits = /"timestamp":(\d+)/.exec(body)![1]!;

    const block = await fetchFinalBlock(transport);
    expect(block).toEqual({
      ok: true,
      value: { hash: recorded.blockHash, timestamp: BigInt(digits) },
    });

    // What the obvious field would have given for this very block.
    const parsed = JSON.parse(body).result.header.timestamp as number;
    expect(BigInt(parsed)).not.toBe(BigInt(digits));
  });
});

describe("recorded errors", () => {
  it("recognises a block the node does not have", async () => {
    for (const name of ["unknown-block-key", "unknown-block-call"] as const) {
      expect(await failureOf(errors.errors[name])).toMatchObject({
        kind: "block-not-found",
        requested: "pinned",
      });
    }
  });

  it("reports a method the endpoint does not offer", async () => {
    expect(await failureOf(errors.errors["unknown-rpc-method"])).toEqual({
      kind: "rpc-rejected",
      message: "EXPERIMENTAL_no_such_method",
    });
  });

  /** Nothing in it says which argument was malformed. */
  it("cannot attribute a malformed account ID", async () => {
    expect(
      await failureOf(errors.errors["malformed-account-id"]),
    ).toMatchObject({ kind: "rpc-rejected" });
  });

  /** Why the resolver does not use `query`: no cause, and not even an error. */
  it("finds no structure in what `query` answers", () => {
    for (const name of ["query-key-absent", "query-no-method"] as const) {
      const body = JSON.parse(errors.errors[name].body);
      expect(body.error).toBeUndefined();
      expect(body.result.error).toBeTypeOf("string");
    }
  });
});

describe("errors that were not recorded", () => {
  /** As testnet sent it: no cause, and an `id` that is not ours. */
  it("treats rate limiting as unavailable", async () => {
    const message =
      "Rate limits exceeded. For higher rate limits get a subscription at https://fastnear.com";
    const body = `{"jsonrpc": "2.0", "error": {"code": -429, "message": "${message}"}, "id": "1"}`;
    expect(await failureOf({ status: 429, body })).toEqual({
      kind: "rpc-unavailable",
      message,
    });
  });

  it.each([408, 500, 502, 503])(
    "treats HTTP %i as unavailable",
    async (status) => {
      expect(await failureOf({ status, body: "<html>" })).toEqual({
        kind: "rpc-unavailable",
        message: `HTTP ${status}: <html>`,
      });
    },
  );

  it.each([
    "NO_SYNCED_BLOCKS",
    "NOT_SYNCED_YET",
    "UNAVAILABLE_SHARD",
    "INTERNAL_ERROR",
    "TIMEOUT_ERROR",
  ])("treats %s as unavailable", async (name) => {
    const body = JSON.stringify({ error: { cause: { name }, message: "m" } });
    expect(await failureOf({ status: 200, body })).toEqual({
      kind: "rpc-unavailable",
      message: "m",
    });
  });

  it.each([
    [401, "Unauthorized"],
    [403, "{}"],
    [200, "not json"],
    [200, "null"],
    [200, "{}"],
    [200, '{"result":[]}'],
    [200, '{"error":{"message":"m"}}'],
    [404, '{"result":{"block_hash":"pinned"}}'],
  ])("treats HTTP %i %s as rejected", async (status, body) => {
    expect((await failureOf({ status, body })).kind).toBe("rpc-rejected");
  });

  it("treats a transport that throws as unavailable", async () => {
    const view = await viewAccessKey(
      async () => {
        throw new Error("ECONNREFUSED");
      },
      "a.near",
      "k",
      BLOCK,
    );
    expect(view).toEqual({
      ok: false,
      failure: { kind: "rpc-unavailable", message: "ECONNREFUSED" },
    });
  });
});

describe("the block check", () => {
  const result = (fields: object) => ({
    status: 200,
    body: JSON.stringify({ result: fields }),
  });
  const error = (name: string, info: object) => ({
    status: 200,
    body: JSON.stringify({ error: { cause: { name, info }, message: "m" } }),
  });

  /** Without this, errors could not be checked at all. */
  it("can rely on nodes naming the block, in errors too", () => {
    for (const { exchanges, blockHash } of recordings) {
      for (const { request, body } of exchanges) {
        if (!request.method.startsWith("EXPERIMENTAL_")) {
          continue;
        }
        const { result, error } = JSON.parse(body);
        expect((result ?? error.cause.info).block_hash).toBe(blockHash);
      }
    }
  });

  it.each([
    ["a result", result({ block_hash: "other" }), "other"],
    ["a result naming no block", result({}), null],
    ["an error", error("UNKNOWN_ACCOUNT", { block_hash: "other" }), "other"],
    ["an error naming no block", error("UNKNOWN_ACCOUNT", {}), null],
  ])("covers %s", async (_name, response, received) => {
    expect(await failureOf(response)).toEqual({
      kind: "block-mismatch",
      requested: "pinned",
      received,
    });
  });
});
