import { describe, expect, it } from "vitest";

import { resolveContract } from "../../src/resolver/contract.js";
import type { RpcRequest } from "../../src/resolver/transport.js";

import { type Exchange, altered, recording, replay } from "./replay.js";

const CALL = "EXPERIMENTAL_call_function";

async function attempt(name: string, exchanges?: Exchange[]) {
  const recorded = recording(name);
  const { transport, unexpected } = replay(exchanges ?? recorded.exchanges);
  const result = await resolveContract(recorded.authorization, {
    transport,
    node: { accountId: recorded.accountId, path: [] },
    block: { hash: recorded.blockHash, timestamp: 0n },
  });
  expect(unexpected).toEqual([]);
  return result;
}

describe("contract resolution", () => {
  it("returns the payload byte for byte", async () => {
    expect(await attempt("contract-leaf")).toEqual({
      ok: true,
      resolution: { payload: 'Hello, "Near"!\n👋', pending: [] },
    });
  });

  it("returns pending sub-authorizations", async () => {
    expect(await attempt("contract-pending")).toEqual({
      ok: true,
      resolution: {
        payload: "Hello, Near!",
        pending: [
          {
            accountId: "contract.nep641-fixtures.testnet",
            authorization: "leaf Hello, Near!",
            expect: "Hello, Near!",
          },
        ],
      },
    });
  });

  it.each(["no-account", "no-contract", "no-method"])(
    "has no resolver to call: %s",
    async (name) => {
      expect(await attempt(name)).toMatchObject({
        ok: false,
        failure: { category: "account", kind: "no-resolver" },
      });
    },
  );

  it.each([
    [
      "contract-panic",
      'Smart contract panicked: unknown command "reject"\nnothing authorized',
    ],
    [
      "contract-out-of-gas",
      "Exceeded the maximum amount of gas allowed to burn per contract.",
    ],
    [
      "contract-trap",
      "WebAssembly trap: An `unreachable` opcode was executed.",
    ],
  ])("passes on what the node said: %s", async (name, message) => {
    expect(await attempt(name)).toMatchObject({
      ok: false,
      failure: { category: "unclassified", kind: "contract-rejected", message },
    });
  });

  it("falls back to `data` without the structured message", async () => {
    const exchanges = altered(
      recording("contract-panic").exchanges,
      CALL,
      (response) => ({
        ...response,
        body: response.body.replace('"ExecutionError":', '"SomethingNew":'),
      }),
    );
    expect(await attempt("contract-panic", exchanges)).toMatchObject({
      failure: {
        kind: "contract-rejected",
        message: expect.stringMatching(/^Function call returned an error: /),
      },
    });
  });

  it("blames the account for a malformed resolution", async () => {
    expect(await attempt("contract-malformed")).toMatchObject({
      ok: false,
      failure: { category: "account", kind: "malformed-resolution" },
    });
  });

  it("does not believe an answer about another block", async () => {
    const { exchanges, blockHash } = recording("contract-leaf");
    const stale = altered(exchanges, CALL, (response) => ({
      ...response,
      body: response.body.replace(blockHash, "other"),
    }));
    expect(await attempt("contract-leaf", stale)).toMatchObject({
      ok: false,
      failure: { category: "temporary", kind: "block-mismatch" },
    });
  });

  it("sends the path bottom-up", async () => {
    const sent: RpcRequest[] = [];
    await resolveContract("blob", {
      transport: async (request) => {
        sent.push(request);
        throw new Error("offline");
      },
      node: { accountId: "c.near", path: ["b.near", "a.near"] },
      block: { hash: "pinned", timestamp: 0n },
    });
    const { args_base64 } = sent[0]!.params as { args_base64: string };
    expect(Buffer.from(args_base64, "base64").toString()).toBe(
      '{"path":["b.near","a.near"],"authorization":"blob"}',
    );
  });
});
