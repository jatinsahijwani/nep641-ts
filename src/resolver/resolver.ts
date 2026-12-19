/**
 * Resolves offchain authorizations against chain state.
 *
 * Ported from `resolver/mod.rs`. Spec section: `Caller-side resolution
 * algorithm`. Only top-level authorizations so far: a contract that asks for
 * sub-authorizations is refused with `pending-unsupported`.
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
} from "./failure.js";
import { fetchChainId, fetchFinalBlock } from "./rpc.js";
import type { RpcTransport } from "./transport.js";

export class RpcResolver {
  /** The chain the endpoint serves, as it reported itself. */
  readonly chainId: string;
  readonly #transport: RpcTransport;

  private constructor(transport: RpcTransport, chainId: string) {
    this.#transport = transport;
    this.chainId = chainId;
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
   * @throws {ResolveError} if the endpoint does not answer.
   */
  static async create(transport: RpcTransport): Promise<RpcResolver> {
    const chainId = await fetchChainId(transport);
    if (!chainId.ok) {
      throw new ResolveError({
        category: "temporary",
        node: null,
        ...chainId.failure,
      });
    }
    return new RpcResolver(transport, chainId.value);
  }

  /**
   * Resolve a top-level authorization to the payload it authorizes.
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
   * @throws {ResolveError} with the reason, if it does not resolve.
   */
  async resolveAuth(
    accountId: AccountId,
    authorization: string,
  ): Promise<string> {
    const node: ResolutionNode = { accountId, path: [] };

    // Valid by construction in Rust. Nodes do reject a bad one, but with an
    // error that does not say which argument was at fault.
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

    const context: AttemptContext = {
      transport: this.#transport,
      node,
      block: block.value,
    };

    // Started before the key is awaited, so the two run concurrently
    // (`resolver/mod.rs:324-328`).
    const contractAttempt = resolveContract(authorization, context);
    const byKey = offline.ok
      ? await resolveAccessKey(offline.auth, context)
      : offline;

    // A full-access key takes precedence (`resolver/mod.rs:332-336`). Whatever
    // the contract says cannot change that, so it is not waited for.
    if (byKey.ok) {
      return byKey.resolution.payload;
    }

    const byContract = await contractAttempt;
    if (!byContract.ok) {
      throw new ResolveError(moreRelevant(byKey.failure, byContract.failure));
    }
    if (byContract.resolution.pending.length > 0) {
      const unsupported: ResolveFailure = {
        category: "invalid-request",
        kind: "pending-unsupported",
        node,
      };
      // The reference, at its default limits, reports the pending entries here
      // and not the failed key check (`resolver/mod.rs:203-207`). A lookup that
      // could not finish still comes first: it might have succeeded.
      throw new ResolveError(
        "category" in byKey.failure && byKey.failure.category === "temporary"
          ? { ...byKey.failure, otherAttempt: unsupported }
          : { ...unsupported, otherAttempt: byKey.failure },
      );
    }
    return byContract.resolution.payload;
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
