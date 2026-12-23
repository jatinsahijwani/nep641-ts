import { describe, expect, it } from "vitest";

import {
  type ResolveFailure,
  ResolveError,
  RpcResolver,
  type RpcTransport,
} from "../../src/index.js";

import {
  type Exchange,
  altered,
  recording,
  recordings,
  replay,
} from "./replay.js";

const LOOKUP = "EXPERIMENTAL_view_access_key";
const CALL = "EXPERIMENTAL_call_function";

async function failure(promise: Promise<unknown>): Promise<ResolveFailure> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ResolveError);
  return (error as ResolveError).failure;
}

async function resolve(name: string, exchanges?: Exchange[]) {
  const { accountId, authorization, ...recorded } = recording(name);
  const { transport, log, unexpected } = replay(
    exchanges ?? recorded.exchanges,
  );
  const resolver = await RpcResolver.create(transport);
  const result = resolver.resolveAuth(accountId, authorization);
  await result.catch(() => {});
  expect(unexpected).toEqual([]);
  return { result, log };
}

const failureOf = async (name: string, exchanges?: Exchange[]) =>
  failure((await resolve(name, exchanges)).result);

/** An endpoint that stops answering one method. */
const down = (name: string, method: string) =>
  altered(recording(name).exchanges, method, () => ({
    status: 503,
    body: "down",
  }));

describe("resolving recorded authorizations", () => {
  it.each([
    ["full-access-key", "Hello, Near!"],
    ["gas-key-full-access", "Hello, Near!"],
    ["implicit-account", "Hello, Near!"],
    ["contract-leaf", 'Hello, "Near"!\n👋'],
  ])("authorizes %s", async (name, payload) => {
    expect(await (await resolve(name)).result).toBe(payload);
  });

  it("puts a full-access key ahead of the contract", async () => {
    expect(await (await resolve("key-over-contract")).result).toBe(
      "Hello, Near!",
    );
    // The contract alone would have refused.
    const exchanges = down("key-over-contract", LOOKUP);
    expect(await failureOf("key-over-contract", exchanges)).toMatchObject({
      otherAttempt: { kind: "contract-rejected" },
    });
  });

  it("refuses sub-authorizations at the default limits", async () => {
    expect(await failureOf("contract-pending")).toMatchObject({
      category: "invalid-request",
      kind: "max-depth-exceeded",
      limit: 0,
      otherAttempt: { kind: "not-access-key" },
    });
  });

  /**
   * The assertions of the reference's own test, in its order
   * (`resolver/access_keys.rs:188-216`).
   */
  it("follows the key, not the blob", async () => {
    // Resolves for the signer,
    expect(await (await resolve("key-before-rotation")).result).toBe(
      "Hello, Near!",
    );
    // not for another account,
    expect((await failureOf("signer-id-mismatch")).kind).toBe(
      "signer-id-mismatch",
    );
    // and no longer once the key has been deleted.
    const before = recording("key-before-rotation").authorization;
    expect(recording("key-after-rotation").authorization).toBe(before);
    expect((await failureOf("key-after-rotation")).kind).toBe("key-absent");
  });
});

describe("requests", () => {
  it("pins everything to one block", async () => {
    for (const { name, blockHash } of recordings) {
      const { accountId, authorization, exchanges } = recording(name);
      const { transport } = replay(exchanges);
      const blocks: unknown[] = [];
      let finalBlocks = 0;
      const resolver = await RpcResolver.create(async (request) => {
        const params = request.params as Record<string, unknown>;
        if (request.method === "block") {
          finalBlocks += 1;
        } else if (request.method !== "status") {
          blocks.push(params["block_id"]);
        }
        return transport(request);
      });
      await resolver.resolveAuth(accountId, authorization).catch(() => {});

      expect(finalBlocks).toBe(1);
      expect(blocks.length).toBeGreaterThan(0);
      expect(new Set(blocks)).toEqual(new Set([blockHash]));
    }
  });

  it("makes both attempts at the same time", async () => {
    const { accountId, authorization, exchanges } =
      recording("full-access-key");
    const { transport } = replay(exchanges);
    const waiting = new Map<string, () => void>();
    const resolver = await RpcResolver.create(async (request) => {
      if (request.method.startsWith("EXPERIMENTAL_")) {
        // Nobody is answered until both have asked.
        await new Promise<void>((done) => {
          waiting.set(request.method, done);
          if (waiting.size === 2) {
            waiting.forEach((go) => go());
          }
        });
      }
      return transport(request);
    });
    expect(await resolver.resolveAuth(accountId, authorization)).toBe(
      "Hello, Near!",
    );
  });

  it("does not wait for the contract once the key is good", async () => {
    const { accountId, authorization, exchanges } =
      recording("full-access-key");
    const { transport } = replay(exchanges);
    const resolver = await RpcResolver.create((request) =>
      request.method === CALL ? new Promise(() => {}) : transport(request),
    );
    expect(await resolver.resolveAuth(accountId, authorization)).toBe(
      "Hello, Near!",
    );
  });

  it("makes none for a malformed account ID", async () => {
    const { transport, log } = replay(recording("no-contract").exchanges);
    const resolver = await RpcResolver.create(transport);
    expect(
      await failure(resolver.resolveAuth("Bad..Account", "x")),
    ).toMatchObject({
      category: "invalid-request",
      kind: "invalid-account-id",
    });
    expect(log).toEqual(["status"]);
  });
});

describe("which failure is reported", () => {
  it("the contract's, when the blob was not for a key", async () => {
    expect(await failureOf("contract-panic")).toMatchObject({
      kind: "contract-rejected",
      otherAttempt: { kind: "not-access-key" },
    });
  });

  it("the key check's, when the blob was for a key", async () => {
    expect(await failureOf("both-fail")).toMatchObject({
      kind: "key-absent",
      otherAttempt: { kind: "contract-rejected" },
    });
  });

  /** The departure from the reference. */
  it("a key lookup that could not finish, ahead of the contract's", async () => {
    const exchanges = down("full-access-key", LOOKUP);
    expect(await failureOf("full-access-key", exchanges)).toMatchObject({
      category: "temporary",
      kind: "rpc-unavailable",
      otherAttempt: { kind: "no-resolver" },
    });
  });

  /** Derived: a key blob, on a contract that answers with pending entries. */
  it("a cap ranks below an unfinished lookup only", async () => {
    const pending = recording("contract-pending").exchanges.at(-1)!;
    const answer = ({ status, body }: Exchange) => ({ status, body });

    const refused = altered(recording("both-fail").exchanges, CALL, () =>
      answer(pending),
    );
    expect(await failureOf("both-fail", refused)).toMatchObject({
      kind: "max-depth-exceeded",
      otherAttempt: { kind: "key-absent" },
    });

    const unfinished = altered(refused, LOOKUP, () => ({
      status: 503,
      body: "down",
    }));
    expect(await failureOf("both-fail", unfinished)).toMatchObject({
      kind: "rpc-unavailable",
      otherAttempt: { kind: "max-depth-exceeded" },
    });
  });

  it("a failed key check, even if the contract could not answer", async () => {
    const exchanges = down("key-absent", CALL);
    expect(await failureOf("key-absent", exchanges)).toMatchObject({
      kind: "key-absent",
      otherAttempt: { kind: "rpc-unavailable" },
    });
  });

  it("a failed offline check, even if no block could be fetched", async () => {
    const exchanges = down("invalid-signature", "block");
    expect(await failureOf("invalid-signature", exchanges)).toMatchObject({
      kind: "invalid-signature",
      otherAttempt: { kind: "rpc-unavailable", node: null },
    });
  });

  it.each(["full-access-key", "contract-leaf"])(
    "the endpoint's, when no block could be fetched for %s",
    async (name) => {
      expect(await failureOf(name, down(name, "block"))).toMatchObject({
        category: "temporary",
        kind: "rpc-unavailable",
        node: null,
      });
    },
  );

  it("the endpoint's, when it does not say which chain it serves", async () => {
    const offline: RpcTransport = async () => {
      throw new Error("ECONNREFUSED");
    };
    expect(await failure(RpcResolver.create(offline))).toEqual({
      category: "temporary",
      kind: "rpc-unavailable",
      node: null,
      message: "ECONNREFUSED",
    });
  });

  /** Derived: only the hash is changed, in both answers. */
  it("a block mismatch, when every answer is about another block", async () => {
    const { exchanges, blockHash } = recording("full-access-key");
    const stale = [LOOKUP, CALL].reduce(
      (all, method) =>
        altered(all, method, (response) => ({
          ...response,
          body: response.body.replace(blockHash, "other"),
        })),
      exchanges,
    );
    expect(await failureOf("full-access-key", stale)).toMatchObject({
      category: "temporary",
      kind: "block-mismatch",
      requested: blockHash,
      received: "other",
    });
  });
});
