/**
 * Resolution through the account's own contract.
 *
 * Ported from `resolver/contract.rs`. Spec section: `Method`.
 */

import { base64 } from "@scure/base";

import type { Attempt, AttemptContext } from "./attempt.js";
import type { ResolveFailure } from "./failure.js";
import {
  ResolutionParseError,
  parseAuthorizationResolution,
} from "./resolution.js";
import { type StateError, viewFunction } from "./rpc.js";

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Whether the node says there was nothing to call: no account, no contract, or
 * no such method.
 *
 * The first two are the reference's `NoResolve` (`resolver/contract.rs:40-42`,
 * with `near-kit-0.13.0/src/client/rpc.rs:415-427`). It reports the third as a
 * panic. All three are read from structured fields, never from text.
 */
function hasNoResolver({ cause, info }: StateError): boolean {
  if (cause === "UNKNOWN_ACCOUNT" || cause === "NO_CONTRACT_CODE") {
    return true;
  }
  const vmError = asObject(info["vm_error"]);
  return (
    vmError["MethodResolveError"] === "MethodNotFound" ||
    "CodeDoesNotExist" in asObject(vmError["CompilationError"])
  );
}

/**
 * The contract's own words. `message` holds them too, but as Rust debug output
 * with every quote and line break escaped.
 */
function rejectionMessage({ info, message }: StateError): string {
  const text = asObject(info["vm_error"])["ExecutionError"];
  return typeof text === "string" ? text : message;
}

/** `Vec<u8>` as JSON: an array of numbers. */
function asBytes(value: unknown): Uint8Array | null {
  return Array.isArray(value) &&
    value.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
    ? Uint8Array.from(value as number[])
    : null;
}

/** Call `w_resolve_auth` at the pinned block (`resolver/contract.rs:17-59`). */
export async function resolveContract(
  blob: string,
  { transport, node, block }: AttemptContext,
): Promise<Attempt> {
  const refuse = (failure: ResolveFailure): Attempt => ({ ok: false, failure });

  // The blob goes on exactly as it arrived. `path` is always written, even
  // when empty (`client.rs:18-27`).
  const args = JSON.stringify({ path: node.path, authorization: blob });
  const view = await viewFunction(
    transport,
    node.accountId,
    "w_resolve_auth",
    base64.encode(new TextEncoder().encode(args)),
    block,
  );
  if (!view.ok) {
    return refuse({ category: "temporary", node, ...view.failure });
  }

  if ("error" in view.value) {
    const { error } = view.value;
    return hasNoResolver(error)
      ? refuse({ category: "account", kind: "no-resolver", node })
      : refuse({
          category: "unclassified",
          kind: "contract-rejected",
          node,
          message: rejectionMessage(error),
        });
  }

  const bytes = asBytes(view.value.result["result"]);
  if (bytes === null) {
    return refuse({
      category: "temporary",
      kind: "rpc-rejected",
      node,
      message: "the call_function response has no result bytes",
    });
  }
  try {
    return { ok: true, resolution: parseAuthorizationResolution(bytes) };
  } catch (error) {
    if (error instanceof ResolutionParseError) {
      return refuse({
        category: "account",
        kind: "malformed-resolution",
        node,
        message: error.message,
      });
    }
    throw error;
  }
}
