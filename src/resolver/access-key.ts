/**
 * Resolution through a full-access key.
 *
 * Ported from `resolver/access_keys.rs`. Spec section: `Verification
 * procedure`.
 *
 * Split in two where the reference has one function. Everything up to the
 * signature can be decided without a request, and a failure there is reported
 * even when the endpoint is down.
 */

import {
  type AccessKeyAuthorization,
  AuthorizationParseError,
  parseAccessKeyAuthorization,
  verifyAccessKeyAuthorization,
} from "../access-keys.js";
import { Nep641Error } from "../errors.js";
import { formatPublicKey, toImplicitAccountId } from "../keys.js";
import type { Attempt, AttemptContext } from "./attempt.js";
import type {
  NotAccessKey,
  ResolutionNode,
  ResolveFailure,
} from "./failure.js";
import { viewAccessKey } from "./rpc.js";

export type OfflineCheck =
  | { ok: true; auth: AccessKeyAuthorization }
  | { ok: false; failure: ResolveFailure | NotAccessKey };

function samePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/**
 * The checks that need no chain state, in the reference's order
 * (`resolver/access_keys.rs:26-46`).
 */
export function checkOffline(
  blob: string,
  chainId: string,
  node: ResolutionNode,
): OfflineCheck {
  let auth: AccessKeyAuthorization;
  try {
    auth = parseAccessKeyAuthorization(blob);
  } catch (error) {
    if (error instanceof AuthorizationParseError) {
      return {
        ok: false,
        failure: { kind: "not-access-key", message: error.message },
      };
    }
    throw error;
  }

  const base = { category: "invalid-request", node } as const;
  const { msg } = auth;

  if (msg.chainId !== chainId) {
    return {
      ok: false,
      failure: {
        ...base,
        kind: "chain-id-mismatch",
        expected: chainId,
        received: msg.chainId,
      },
    };
  }
  if (msg.signerId !== node.accountId) {
    return {
      ok: false,
      failure: {
        ...base,
        kind: "signer-id-mismatch",
        expected: node.accountId,
        received: msg.signerId,
      },
    };
  }
  // Both are bottom-up, so they compare directly. The reference holds its path
  // reversed and has to flip it here (`:39`).
  if (!samePath(msg.path, node.path)) {
    return {
      ok: false,
      failure: {
        ...base,
        kind: "path-mismatch",
        expected: node.path,
        received: msg.path,
      },
    };
  }

  try {
    if (!verifyAccessKeyAuthorization(auth)) {
      return { ok: false, failure: { ...base, kind: "invalid-signature" } };
    }
  } catch (error) {
    if (error instanceof Nep641Error) {
      return {
        ok: false,
        failure: { ...base, kind: "encoding-failure", message: error.message },
      };
    }
    throw error;
  }

  return { ok: true, auth };
}

type Permission = "full" | "restricted" | "unknown";

/**
 * A plain permission is a string and one with parameters is an object with a
 * single key (`near-kit-0.13.0/src/types/rpc.rs:159-193`).
 */
function readPermission(value: unknown): Permission {
  const name =
    typeof value === "object" && value !== null ? Object.keys(value)[0] : value;
  switch (name) {
    case "FullAccess":
    case "GasKeyFullAccess":
      return "full";
    case "FunctionCall":
    case "GasKeyFunctionCall":
      return "restricted";
    default:
      return "unknown";
  }
}

/** The checks against the pinned block (`resolver/access_keys.rs:71-116`). */
export async function resolveAccessKey(
  auth: AccessKeyAuthorization,
  { transport, node, block }: AttemptContext,
): Promise<Attempt> {
  const { accessKey, msg } = auth;

  // Before the lookup, not after. The verdict is the same, and a message from
  // the future needs no request.
  if (msg.timestamp > block.timestamp) {
    return {
      ok: false,
      failure: {
        category: "invalid-request",
        kind: "timestamp-in-future",
        node,
        timestamp: msg.timestamp,
        blockTimestamp: block.timestamp,
      },
    };
  }

  const view = await viewAccessKey(
    transport,
    node.accountId,
    formatPublicKey(accessKey),
    block,
  );
  if (!view.ok) {
    return {
      ok: false,
      failure: { category: "temporary", node, ...view.failure },
    };
  }

  const authorized: Attempt = {
    ok: true,
    resolution: { payload: msg.payload, pending: [] },
  };
  const refuse = (
    kind: "key-absent" | "key-not-full-access" | "account-not-found",
  ): Attempt => ({
    ok: false,
    failure: { category: "account", kind, node, accessKey },
  });

  // The reference reports the three refusals below as one (`:107-109`).
  if ("result" in view.value) {
    const { permission } = view.value.result;
    switch (readPermission(permission)) {
      case "full":
        return authorized;
      case "restricted":
        return refuse("key-not-full-access");
      case "unknown":
        return {
          ok: false,
          failure: {
            category: "temporary",
            kind: "rpc-rejected",
            node,
            message: `unknown access key permission: ${JSON.stringify(permission)}`,
          },
        };
    }
  }

  switch (view.value.error.cause) {
    // The account exists, so its owner may have removed the key on purpose.
    // That holds for an implicit account too (`:85-93`).
    case "UNKNOWN_ACCESS_KEY":
      return refuse("key-absent");
    // Nobody has claimed the account yet, and this key can at any time
    // (`:95-101`). Safe only because `viewAccessKey` has checked that the
    // error is about the pinned block: see
    // `docs/ERRORS.md#an-error-that-accepts`.
    case "UNKNOWN_ACCOUNT":
      return toImplicitAccountId(accessKey) === node.accountId
        ? authorized
        : refuse("account-not-found");
    default:
      return {
        ok: false,
        failure: {
          category: "temporary",
          kind: "rpc-rejected",
          node,
          message: view.value.error.message,
        },
      };
  }
}
