/**
 * Resolves offchain authorizations against chain state.
 *
 * Ported from `resolver/mod.rs`. Spec sections: `Pending sub-authorizations`,
 * `Resource limits` and `Caller-side resolution algorithm`.
 */

import { type AccountId, isValidAccountId } from "../message.js";
import { checkOffline, resolveAccessKey } from "./access-key.js";
import type { AttemptContext } from "./attempt.js";
import { resolveContract } from "./contract.js";
import {
  type NotAccessKey,
  type ResolutionNode,
  ResolveError,
  type ResolveFailure,
  type TemporaryFailure,
} from "./failure.js";
import type { AuthorizationResolution } from "./resolution.js";
import { type PinnedBlock, fetchChainId, fetchFinalBlock } from "./rpc.js";
import type { RpcTransport } from "./transport.js";

/**
 * How much of a graph a resolver will walk. The graph is contract output, and
 * untrusted, so both are capped (`nep-0641.md:375`).
 *
 * Both default to zero, as the reference's do (`resolver/mod.rs:47-48`): only
 * top-level authorizations resolve, and any sub-authorization is refused with
 * `max-depth-exceeded`. A multisig or an extension wallet needs them raised.
 *
 * Whatever they are set to, one resolution makes at most
 * `1 + 2 × (1 + maxSubAuthorizations)` requests: one for the block, and at
 * most a key lookup and a view call for each node. Siblings are resolved at
 * once, so a single node can start `maxSubAuthorizations` of them together;
 * limit concurrency in the transport if the endpoint needs it.
 */
export interface ResolverLimits {
  /**
   * The longest path a node may have. A node whose path is this long, and
   * that asks for sub-authorizations, is refused. Default 0.
   */
  maxDepth?: number;
  /**
   * The most sub-authorizations one resolution may ask for, counted over the
   * whole graph, every entry each time it appears. Default 0. Must be at least
   * `maxDepth`: each level of depth takes at least one.
   */
  maxSubAuthorizations?: number;
}

function checkLimit(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(
      `${name} must be a non-negative integer, not ${String(value)}`,
    );
  }
  return value;
}

/**
 * The reference expresses the same rule as an assertion in a builder, and
 * panics (`resolver/mod.rs:109-113`).
 */
function checkLimits(limits: ResolverLimits): Required<ResolverLimits> {
  const maxDepth = checkLimit("maxDepth", limits.maxDepth ?? 0);
  const maxSubAuthorizations = checkLimit(
    "maxSubAuthorizations",
    limits.maxSubAuthorizations ?? 0,
  );
  if (maxDepth > maxSubAuthorizations) {
    throw new RangeError(
      `maxDepth (${maxDepth}) cannot be greater than ` +
        `maxSubAuthorizations (${maxSubAuthorizations})`,
    );
  }
  return { maxDepth, maxSubAuthorizations };
}

export class RpcResolver {
  /** The chain the endpoint serves, as it reported itself. */
  readonly chainId: string;
  readonly maxDepth: number;
  readonly maxSubAuthorizations: number;
  readonly #transport: RpcTransport;

  private constructor(
    transport: RpcTransport,
    chainId: string,
    limits: Required<ResolverLimits>,
  ) {
    this.#transport = transport;
    this.chainId = chainId;
    this.maxDepth = limits.maxDepth;
    this.maxSubAuthorizations = limits.maxSubAuthorizations;
  }

  /**
   * Create a resolver, asking the endpoint which chain it serves
   * (`resolver/mod.rs:38-43`).
   *
   * There is no option to state the chain instead. An authorization is checked
   * against the keys this endpoint returns, so believing a caller who is wrong
   * about the chain would accept mainnet messages on the strength of testnet
   * keys.
   *
   * @throws {RangeError} if the limits are not valid, before any request.
   * @throws {ResolveError} if the endpoint does not answer.
   */
  static async create(
    transport: RpcTransport,
    limits: ResolverLimits = {},
  ): Promise<RpcResolver> {
    const checked = checkLimits(limits);
    const chainId = await fetchChainId(transport);
    if (!chainId.ok) {
      throw new ResolveError({
        category: "temporary",
        node: null,
        ...chainId.failure,
      });
    }
    return new RpcResolver(transport, chainId.value, checked);
  }

  /**
   * Resolve an authorization, and every sub-authorization it asks for, to the
   * payload it authorizes.
   *
   * Everything is read at one final block, fetched anew on every call.
   *
   * **The result still has to be checked.** It is what the account authorized,
   * not necessarily what you asked for. Compare it with the payload you issued,
   * and make sure that one has not been used before. The standard leaves both
   * to the dApp (`nep-0641.md:382`, `:429`).
   *
   * @param authorization the blob exactly as it arrived. Do not parse and
   * re-serialize it.
   * @throws {ResolveError} with the reason, if it does not resolve. When more
   * than one branch fails, the first to fail is reported, and which one that
   * is can vary between calls.
   */
  async resolveAuth(
    accountId: AccountId,
    authorization: string,
  ): Promise<string> {
    const node: ResolutionNode = { accountId, path: [] };

    // Valid by construction in Rust. Nodes do reject a bad one, but with an
    // error that does not say which argument was at fault. Sub-authorization
    // account IDs are checked when the resolution naming them is parsed.
    if (!isValidAccountId(accountId)) {
      throw new ResolveError({
        category: "invalid-request",
        kind: "invalid-account-id",
        node,
      });
    }

    const offline = checkOffline(authorization, this.chainId, node);

    const block = await fetchFinalBlock(this.#transport);
    if (!block.ok) {
      const failure: ResolveFailure = {
        category: "temporary",
        node: null,
        ...block.failure,
      };
      // A failed key check outranks an endpoint that is down.
      throw new ResolveError(
        offline.ok || offline.failure.kind === "not-access-key"
          ? failure
          : { ...offline.failure, otherAttempt: failure },
      );
    }

    const walk = new Walk(this, this.#transport, block.value);
    try {
      return await walk.resolve(node, authorization, null, null);
    } catch (error) {
      if (error instanceof Refusal) {
        throw new ResolveError(error.failure);
      }
      throw error;
    } finally {
      walk.decided = true;
    }
  }
}

/** Ends the walk. Thrown inside it only, and turned into a `ResolveError`. */
class Refusal {
  constructor(readonly failure: ResolveFailure) {}
}

/**
 * A failure in a branch whose key lookup could not finish. A key that had
 * answered would have taken precedence, and ended the branch without anything
 * below it, so the failure might not have happened: the temporary one is
 * reported, with the other attached.
 */
function behind(
  unfinished: TemporaryFailure | null,
  failure: ResolveFailure,
): ResolveFailure {
  return unfinished === null
    ? failure
    : { ...unfinished, otherAttempt: failure };
}

/** One resolution: the pinned block, and what has been spent so far. */
class Walk {
  /** Set once the result is known. Nothing new is started after that. */
  decided = false;
  #subAuthorizations = 0;
  readonly #resolver: RpcResolver;
  readonly #transport: RpcTransport;
  readonly #block: PinnedBlock;

  constructor(
    resolver: RpcResolver,
    transport: RpcTransport,
    block: PinnedBlock,
  ) {
    this.#resolver = resolver;
    this.#block = block;
    // The reference drops the requests still in flight (`resolver/mod.rs:235`).
    // A promise cannot be cancelled, so those finish, unread; this stops any
    // request from starting after the result is known.
    this.#transport = (request) =>
      this.decided
        ? Promise.reject(new Error("the resolution has already been decided"))
        : transport(request);
  }

  /**
   * Resolve one node and everything below it, and return the payload it
   * authorizes.
   *
   * `unfinished` is the highest ancestor's key lookup that could not finish,
   * if there is one; see {@link behind}.
   */
  async resolve(
    node: ResolutionNode,
    authorization: string,
    expect: string | null,
    unfinished: TemporaryFailure | null,
  ): Promise<string> {
    const { resolution, keyFailure } = await this.#attempt(
      node,
      authorization,
      unfinished,
    );

    // The node's own key lookup counts too: had it answered, its payload, and
    // not the contract's, would have been the one compared below.
    const own =
      keyFailure !== null &&
      "category" in keyFailure &&
      keyFailure.category === "temporary"
        ? keyFailure
        : null;
    const below = unfinished ?? own;
    /** A failure charged to this node, once its contract's answer is used. */
    const refuse = (failure: ResolveFailure): never => {
      throw new Refusal(
        behind(
          below,
          keyFailure === null || own !== null
            ? failure
            : { ...failure, otherAttempt: keyFailure },
        ),
      );
    };

    // In the reference's order: `expect` (`resolver/mod.rs:350-358`), then
    // depth (`:203-207`), then count (`:209-216`). Plain string equality, as
    // the reference compares two `String`s: see `docs/SPEC-NOTES.md`.
    if (expect !== null && resolution.payload !== expect) {
      refuse({
        category: "invalid-request",
        kind: "expect-mismatch",
        node,
        expected: expect,
        received: resolution.payload,
      });
    }
    const { pending } = resolution;
    if (pending.length === 0) {
      return resolution.payload;
    }
    const { maxDepth, maxSubAuthorizations } = this.#resolver;
    if (node.path.length >= maxDepth) {
      refuse({
        category: "invalid-request",
        kind: "max-depth-exceeded",
        node,
        limit: maxDepth,
      });
    }
    // Counted when the entries arrive, before any of them is resolved.
    this.#subAuthorizations += pending.length;
    if (this.#subAuthorizations > maxSubAuthorizations) {
      refuse({
        category: "invalid-request",
        kind: "too-many-sub-authorizations",
        node,
        limit: maxSubAuthorizations,
      });
    }
    if (this.decided) {
      // Another branch has already failed. Its error is the one reported.
      return resolution.payload;
    }

    // Bottom-up: the parent goes in front (`nep-0641.md:410`). All at once,
    // and the first to fail ends the resolution (`resolver/mod.rs:222-238`).
    // Each entry is resolved on its own, even if an identical one already
    // was, as in the reference.
    const path = [node.accountId, ...node.path];
    await Promise.all(
      pending.map((sub) =>
        this.resolve(
          { accountId: sub.accountId, path },
          sub.authorization,
          sub.expect,
          below,
        ),
      ),
    );
    return resolution.payload;
  }

  /**
   * Both interpretations of a blob (`resolver/mod.rs:323-337`).
   *
   * `keyFailure` is why the key did not resolve it, when the contract did.
   */
  async #attempt(
    node: ResolutionNode,
    authorization: string,
    unfinished: TemporaryFailure | null,
  ): Promise<{
    resolution: AuthorizationResolution;
    keyFailure: ResolveFailure | NotAccessKey | null;
  }> {
    const context: AttemptContext = {
      transport: this.#transport,
      node,
      block: this.#block,
    };
    const offline = checkOffline(authorization, this.#resolver.chainId, node);

    // Started before the key is awaited, so the two run concurrently
    // (`resolver/mod.rs:324-328`).
    const contractAttempt = resolveContract(authorization, context);
    const byKey = offline.ok
      ? await resolveAccessKey(offline.auth, context)
      : offline;

    // A full-access key takes precedence, and ends the branch
    // (`resolver/mod.rs:332-336`). Whatever the contract says cannot change
    // that, so it is not waited for.
    if (byKey.ok) {
      return {
        resolution: { payload: byKey.resolution.payload, pending: [] },
        keyFailure: null,
      };
    }

    const byContract = await contractAttempt;
    if (!byContract.ok) {
      throw new Refusal(
        behind(unfinished, moreRelevant(byKey.failure, byContract.failure)),
      );
    }
    return { resolution: byContract.resolution, keyFailure: byKey.failure };
  }
}

/**
 * Which failure to report when both attempts failed. The other is attached.
 *
 * Once the blob has parsed, it was meant for a key, and what happened to the
 * key is the answer. For a failed check that is the reference's rule
 * (`resolver/mod.rs:329-331`). For a lookup that could not finish the reference
 * reports the contract's failure, and this package does not: see
 * `docs/ERRORS.md#where-this-departs-from-the-reference`.
 */
function moreRelevant(
  byKey: ResolveFailure | NotAccessKey,
  byContract: ResolveFailure,
): ResolveFailure {
  return byKey.kind === "not-access-key"
    ? { ...byContract, otherAttempt: byKey }
    : { ...byKey, otherAttempt: byContract };
}
