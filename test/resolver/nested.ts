import type { RpcTransport } from "../../src/resolver/transport.js";

import nested from "../fixtures/testnet/nested.json" with { type: "json" };
import verdicts from "../fixtures/resolver-verdicts.json" with { type: "json" };
import type { Exchange } from "./replay.js";

export { nested, verdicts };

export const shared = nested.shared as Exchange[];
export const blockHash = JSON.parse(shared[1]!.body).result.header
  .hash as string;

export function graph(name: string) {
  const found = nested.graphs.find((g) => g.name === name);
  if (found === undefined) {
    throw new Error(`no graph named ${name}`);
  }
  return found;
}

/**
 * The answers one verdict is resolved over: the graph's recordings, with the
 * one answer a derived verdict replaces swapped for the one it names.
 */
export function exchangesFor(name: string): Exchange[] {
  const verdict = nested.verdicts.find((v) => v.name === name);
  if (verdict === undefined) {
    throw new Error(`no verdict named ${name}`);
  }
  const exchanges = [
    ...shared,
    ...(graph(verdict.graph).exchanges as Exchange[]),
  ];
  const { derived } = verdict;
  if (derived === null) {
    return exchanges;
  }
  let replaced = 0;
  const result = exchanges.map((exchange) => {
    const params = exchange.request.params as { account_id?: string };
    if (
      exchange.request.method !== derived.method ||
      params.account_id !== derived.account_id
    ) {
      return exchange;
    }
    replaced += 1;
    return { ...exchange, status: derived.status, body: derived.body };
  });
  if (replaced !== 1) {
    throw new Error(`${name}: replaced ${replaced} answers, not 1`);
  }
  return result;
}

/** A recorded body, as a template for answers no recording has. */
function template(graphName: string, index: number) {
  return JSON.parse(graph(graphName).exchanges[index]!.body);
}

/** What a fake account's contract does with a blob at a path. */
export type FakeContract = (
  authorization: string,
  path: string[],
) =>
  | {
      payload: string;
      pending?: { account_id: string; authorization: string; expect: string }[];
    }
  | "panic";

export interface FakeChain {
  contracts: Record<string, FakeContract>;
  /** Accounts whose key lookup answers HTTP 503. Every other lookup finds `FullAccess`. */
  keyDown?: string[];
  /** Milliseconds before each answer. */
  delay?: (method: string, accountId: string) => number;
}

/**
 * A chain made of recorded bodies, for the rules no recording can exercise
 * and the reference cannot be compared on. Nothing here is a verdict of the
 * reference.
 */
export function fakeChain({ contracts, keyDown = [], delay }: FakeChain) {
  /** Every request, in the order it was sent. `path` is the view call's. */
  const log: {
    method: string;
    accountId: string;
    path: string[] | undefined;
  }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const transport: RpcTransport = async ({ method, params }) => {
    const p = params as {
      account_id?: string;
      args_base64?: string;
      block_id?: string;
      finality?: string;
    };
    const accountId = p.account_id ?? "";
    const args =
      p.args_base64 === undefined
        ? undefined
        : (JSON.parse(Buffer.from(p.args_base64, "base64").toString()) as {
            path: string[];
            authorization: string;
          });
    log.push({ method, accountId, path: args?.path });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise((done) =>
        setTimeout(done, delay?.(method, accountId) ?? 0),
      );
      return answer(method, accountId, args);
    } finally {
      inFlight -= 1;
    }
  };

  function answer(
    method: string,
    accountId: string,
    args: { path: string[]; authorization: string } | undefined,
  ) {
    if (method === "status" || method === "block") {
      const exchange = shared.find((e) => e.request.method === method)!;
      return { status: exchange.status, body: exchange.body };
    }
    if (method === "EXPERIMENTAL_view_access_key") {
      if (keyDown.includes(accountId)) {
        return { status: 503, body: "Service Unavailable" };
      }
      return { status: 200, body: JSON.stringify(template("depth-1-key", 1)) };
    }
    const contract = contracts[accountId];
    if (contract === undefined) {
      return { status: 200, body: JSON.stringify(template("depth-1-key", 2)) };
    }
    const reply = contract(args!.authorization, args!.path);
    if (reply === "panic") {
      return {
        status: 200,
        body: JSON.stringify(template("sub-contract-rejected", 1)),
      };
    }
    const body = template("expect-mismatch", 1);
    body.result.result = [...Buffer.from(JSON.stringify(reply))];
    return { status: 200, body: JSON.stringify(body) };
  }

  return {
    transport,
    log,
    get maxInFlight() {
      return maxInFlight;
    },
  };
}
