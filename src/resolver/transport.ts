/**
 * The network boundary of the resolver.
 *
 * The package ships no endpoint and opens no connection of its own accord: the
 * caller supplies a {@link RpcTransport}, or a URL for {@link httpTransport}
 * to turn into one.
 */

/** A JSON-RPC request, ready to serialize. */
export interface RpcRequest {
  jsonrpc: "2.0";
  id: string;
  method: string;
  params: unknown;
}

/**
 * An HTTP response, unparsed.
 *
 * Raw on purpose. Which error a failed resolution reports depends on fields
 * deep inside the body, and on the status when the body has none, and client
 * libraries tend to fold both into an error of their own.
 */
export interface RpcResponse {
  status: number;
  body: string;
}

/**
 * Sends one JSON-RPC request and returns whatever came back.
 *
 * Resolve for **every** HTTP response, including error statuses. Reject only
 * when there was no response at all; the resolver reports that as
 * `rpc-unavailable`. Retrying, if wanted, belongs in here.
 */
export type RpcTransport = (request: RpcRequest) => Promise<RpcResponse>;

/** The part of `fetch` that {@link httpTransport} uses. */
export type FetchLike = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<{ status: number; text(): Promise<string> }>;

export interface HttpTransportOptions {
  /** Defaults to the global `fetch`. */
  fetch?: FetchLike;
  /** Added to every request, for example an API key. */
  headers?: Record<string, string>;
  /** Per request, response body included. Defaults to ten seconds. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/** A transport that POSTs to one endpoint. It does not retry. */
export function httpTransport(
  url: string,
  options: HttpTransportOptions = {},
): RpcTransport {
  // Looked up per call and called as a plain function: browsers reject a
  // `fetch` invoked with another object as `this`.
  const send: FetchLike =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  return async (request) => {
    const response = await send(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...options.headers },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    return { status: response.status, body: await response.text() };
  };
}
