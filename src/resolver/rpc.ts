/**
 * The four requests the resolver makes, and what their answers mean.
 *
 * The state lookups use `EXPERIMENTAL_view_access_key` and
 * `EXPERIMENTAL_call_function`, as the reference's client does
 * (`near-kit-0.13.0/src/client/rpc.rs:546`, `:615`), and not `query`. `query`
 * reports an absent key and a missing method as prose inside a successful
 * result, so telling either apart would mean matching on text. See
 * `docs/SPEC-NOTES.md#the-resolver-depends-on-experimental_-rpc-methods`.
 */

import type { AccountId } from "../message.js";
import type { RpcFailureKind } from "./failure.js";
import type { RpcResponse, RpcTransport } from "./transport.js";

type JsonObject = Record<string, unknown>;

/** A request that produced no usable answer. Always temporary. */
export type RpcFailure = RpcFailureKind & { message?: string };

/** The block everything is read at. */
export interface PinnedBlock {
  hash: string;
  /** UNIX nanoseconds. */
  timestamp: bigint;
}

/** An error the node attributed to chain state rather than to itself. */
export interface StateError {
  cause: string;
  info: JsonObject;
  message: string;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; failure: RpcFailure };

/** Either the state asked for, or the reason it is not there. */
export type View = Outcome<{ result: JsonObject } | { error: StateError }>;

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function failed(failure: RpcFailure): { ok: false; failure: RpcFailure } {
  return { ok: false, failure };
}

function rejected(message: string) {
  return failed({ kind: "rpc-rejected", message });
}

/** Statuses that say "not now" (`near-kit-0.13.0/src/client/rpc.rs:1064-1070`). */
function isBusy(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** The node's own trouble, by `cause.name` (`rpc.rs:457-488`). */
const UNAVAILABLE = new Set([
  "INTERNAL_ERROR",
  "NO_SYNCED_BLOCKS",
  "NOT_SYNCED_YET",
  "TIMEOUT_ERROR",
  "UNAVAILABLE_SHARD",
]);

/**
 * Send a request and separate an answer from the lack of one.
 *
 * The HTTP status is looked at first. Rate limiting arrives with a well-formed
 * JSON-RPC body whose error has no `cause`, code -429, and somebody else's
 * `id`, so the body alone would read as an unrecognised error. The `id` is not
 * checked for the same reason, and need not be: the transport pairs each
 * response with its request.
 */
async function call(
  transport: RpcTransport,
  method: string,
  params: unknown,
): Promise<Outcome<{ result: JsonObject } | { error: StateError }>> {
  let response: RpcResponse;
  try {
    response = await transport({
      jsonrpc: "2.0",
      id: "nep641",
      method,
      params,
    });
  } catch (error) {
    return failed({
      kind: "rpc-unavailable",
      message: error instanceof Error ? error.message : String(error),
    });
  }

  let body: JsonObject | null = null;
  try {
    body = asObject(JSON.parse(response.body));
  } catch {
    // Not JSON: an HTML error page, or a proxy's plain text.
  }
  const error = asObject(body?.["error"]);
  const raw = `HTTP ${response.status}: ${response.body}`;
  // `data` is the specific text. `message` is "Server error" for nearly
  // everything, but is where a rate limiter explains itself.
  const message =
    [error?.["data"], error?.["message"]].find(
      (text): text is string => typeof text === "string",
    ) ?? raw;

  if (isBusy(response.status)) {
    return failed({ kind: "rpc-unavailable", message });
  }
  if (error !== null) {
    // The numeric code is no help. A block the node lacks, an account that
    // does not exist and a contract panic are all -32000, all over HTTP 200.
    const cause = asObject(error["cause"]);
    const name = cause?.["name"];
    if (typeof name !== "string") {
      return rejected(message);
    }
    if (UNAVAILABLE.has(name)) {
      return failed({ kind: "rpc-unavailable", message });
    }
    const info = asObject(cause?.["info"]) ?? {};
    return { ok: true, value: { error: { cause: name, info, message } } };
  }

  const result = asObject(body?.["result"]);
  if (result === null || response.status < 200 || response.status > 299) {
    return rejected(raw);
  }
  return { ok: true, value: { result } };
}

/** The chain ID the node reports (`resolver/mod.rs:39-43`). */
export async function fetchChainId(
  transport: RpcTransport,
): Promise<Outcome<string>> {
  const reply = await call(transport, "status", []);
  if (!reply.ok) {
    return reply;
  }
  if ("error" in reply.value) {
    return rejected(reply.value.error.message);
  }
  const chainId = reply.value.result["chain_id"];
  return typeof chainId === "string"
    ? { ok: true, value: chainId }
    : rejected("the status response has no chain_id");
}

/** The latest final block, to pin everything else to. */
export async function fetchFinalBlock(
  transport: RpcTransport,
): Promise<Outcome<PinnedBlock>> {
  const reply = await call(transport, "block", { finality: "final" });
  if (!reply.ok) {
    return reply;
  }
  if ("error" in reply.value) {
    return rejected(reply.value.error.message);
  }
  const header = asObject(reply.value.result["header"]);
  const hash = header?.["hash"];
  // Not `timestamp`. That one is a JSON number far above 2^53, and JSON.parse
  // rounds it, possibly upwards, which would let a message through that is
  // still in the future.
  const timestamp = header?.["timestamp_nanosec"];
  if (
    typeof hash !== "string" ||
    typeof timestamp !== "string" ||
    !/^\d+$/.test(timestamp)
  ) {
    return rejected("the block response has no hash or no timestamp_nanosec");
  }
  return { ok: true, value: { hash, timestamp: BigInt(timestamp) } };
}

/** Errors that state a fact about the chain at a block. */
const STATE_ERRORS = new Set([
  "CONTRACT_EXECUTION_ERROR",
  "NO_CONTRACT_CODE",
  "UNKNOWN_ACCESS_KEY",
  "UNKNOWN_ACCOUNT",
]);

/**
 * Read state at the pinned block, and check the answer is about that block.
 *
 * Errors are checked exactly like results. "This account does not exist" is a
 * statement about one block, and for an implicit account it is what makes the
 * resolver **accept**. See `docs/ERRORS.md#an-error-that-accepts`.
 */
async function view(
  transport: RpcTransport,
  method: string,
  params: JsonObject,
  block: PinnedBlock,
): Promise<View> {
  const reply = await call(transport, method, {
    ...params,
    block_id: block.hash,
  });
  if (!reply.ok) {
    return reply;
  }

  if ("error" in reply.value) {
    const { cause, message } = reply.value.error;
    if (cause === "UNKNOWN_BLOCK") {
      return failed({
        kind: "block-not-found",
        requested: block.hash,
        message,
      });
    }
    if (!STATE_ERRORS.has(cause)) {
      return rejected(message);
    }
  }

  const about =
    "error" in reply.value ? reply.value.error.info : reply.value.result;
  const received = about["block_hash"];
  if (received !== block.hash) {
    return failed({
      kind: "block-mismatch",
      requested: block.hash,
      received: typeof received === "string" ? received : null,
    });
  }
  return reply;
}

export function viewAccessKey(
  transport: RpcTransport,
  accountId: AccountId,
  publicKey: string,
  block: PinnedBlock,
): Promise<View> {
  return view(
    transport,
    "EXPERIMENTAL_view_access_key",
    { account_id: accountId, public_key: publicKey },
    block,
  );
}

export function viewFunction(
  transport: RpcTransport,
  accountId: AccountId,
  method: string,
  argsBase64: string,
  block: PinnedBlock,
): Promise<View> {
  return view(
    transport,
    "EXPERIMENTAL_call_function",
    { account_id: accountId, method_name: method, args_base64: argsBase64 },
    block,
  );
}
