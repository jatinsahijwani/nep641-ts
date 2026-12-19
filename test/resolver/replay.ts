import type {
  RpcResponse,
  RpcTransport,
} from "../../src/resolver/transport.js";

import afterRotation from "../fixtures/testnet/after-rotation.json" with { type: "json" };
import beforeRotation from "../fixtures/testnet/before-rotation.json" with { type: "json" };

/** One recorded request and the answer testnet gave. */
export interface Exchange {
  request: { method: string; params: unknown };
  status: number;
  body: string;
}

export interface Recording {
  name: string;
  accountId: string;
  authorization: string;
  exchanges: Exchange[];
  blockHash: string;
}

export const recordings: Recording[] = [beforeRotation, afterRotation].flatMap(
  ({ shared, scenarios }) =>
    scenarios.map((scenario) => ({
      name: scenario.name,
      accountId: scenario.account_id,
      authorization: scenario.authorization,
      exchanges: [...(shared as Exchange[]), ...scenario.exchanges],
      blockHash: JSON.parse(shared[1]!.body).result.header.hash as string,
    })),
);

export function recording(name: string): Recording {
  const found = recordings.find((r) => r.name === name);
  if (found === undefined) {
    throw new Error(`no recording named ${name}`);
  }
  return found;
}

/** Parameters as a string that does not depend on the order of their keys. */
function canonical(params: unknown): string {
  return JSON.stringify(
    Array.isArray(params)
      ? params
      : Object.entries(params as object).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

/**
 * Answers each request with what testnet answered, and keeps a log.
 *
 * A request nobody recorded is an error in the test run, not an RPC failure:
 * the resolver would classify a rejection, so it is also kept in `unexpected`
 * for the test to look at.
 */
export function replay(exchanges: readonly Exchange[]) {
  const log: string[] = [];
  const unexpected: string[] = [];
  const transport: RpcTransport = async ({ method, params }) => {
    log.push(method);
    const match = exchanges.find(
      ({ request }) =>
        request.method === method &&
        canonical(request.params) === canonical(params),
    );
    if (match === undefined) {
      unexpected.push(`${method} ${canonical(params)}`);
      throw new Error(`not recorded: ${method}`);
    }
    return { status: match.status, body: match.body };
  };
  return { transport, log, unexpected };
}

/** Change the answers to one method. Everything else stays as recorded. */
export function altered(
  exchanges: readonly Exchange[],
  method: string,
  change: (response: RpcResponse) => RpcResponse,
): Exchange[] {
  return exchanges.map((exchange) =>
    exchange.request.method === method
      ? { ...exchange, ...change(exchange) }
      : exchange,
  );
}
