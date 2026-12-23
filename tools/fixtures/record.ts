/**
 * Records what a testnet node answers to every request a resolver makes for
 * the scenarios in `scenarios.json`.
 *
 * Run by hand, never by the test suite. See `README.md` in this directory.
 *
 *     npx tsx tools/fixtures/record.ts before-rotation
 *     npx tsx tools/fixtures/record.ts after-rotation
 *     npx tsx tools/fixtures/record.ts errors
 *     npx tsx tools/fixtures/record.ts nested
 */

import { readFileSync, writeFileSync } from "node:fs";

import {
  AuthorizationParseError,
  formatPublicKey,
  parseAccessKeyAuthorization,
  verifyAccessKeyAuthorization,
} from "../../src/index.js";
import {
  ResolutionParseError,
  parseAuthorizationResolution,
} from "../../src/resolver/resolution.js";

const ENDPOINT = "https://rpc.testnet.fastnear.com";

interface Scenario {
  name: string;
  note: string;
  account_id: string;
  authorization: string;
}

interface Exchange {
  request: { method: string; params: unknown };
  status: number;
  /** The response body, exactly as it arrived. */
  body: string;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function record(method: string, params: unknown): Promise<Exchange> {
  for (;;) {
    await sleep(500);
    const response = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "nep641", method, params }),
    });
    const exchange = {
      request: { method, params },
      status: response.status,
      body: await response.text(),
    };
    if (response.status !== 429) {
      return exchange;
    }
    console.log("rate limited, waiting");
    await sleep(20_000);
  }
}

/** The key a resolver looks up, or null if it never gets that far. */
function keyToLookUp(scenario: Scenario): string | null {
  return keyAt(scenario.account_id, scenario.authorization, []);
}

/** The same, for a node anywhere in the graph. `path` is bottom-up. */
function keyAt(
  accountId: string,
  authorization: string,
  path: readonly string[],
): string | null {
  try {
    const auth = parseAccessKeyAuthorization(authorization);
    return auth.msg.chainId === "testnet" &&
      auth.msg.signerId === accountId &&
      auth.msg.path.length === path.length &&
      auth.msg.path.every((id, i) => id === path[i]) &&
      verifyAccessKeyAuthorization(auth)
      ? formatPublicKey(auth.accessKey)
      : null;
  } catch (error) {
    if (error instanceof AuthorizationParseError) {
      return null;
    }
    throw error;
  }
}

function viewKey(accountId: string, publicKey: string, blockHash: string) {
  return record("EXPERIMENTAL_view_access_key", {
    account_id: accountId,
    public_key: publicKey,
    block_id: blockHash,
  });
}

function resolveAuth(
  accountId: string,
  blob: string,
  blockHash: string,
  path: readonly string[] = [],
) {
  const args = JSON.stringify({ path, authorization: blob });
  return record("EXPERIMENTAL_call_function", {
    account_id: accountId,
    method_name: "w_resolve_auth",
    args_base64: Buffer.from(args).toString("base64"),
    block_id: blockHash,
  });
}

async function finalBlock() {
  const block = await record("block", { finality: "final" });
  const hash: string = JSON.parse(block.body).result.header.hash;
  return { block, hash };
}

async function recordScenarios(scenarios: Scenario[]) {
  const status = await record("status", []);
  const { block, hash } = await finalBlock();
  // Only the reference asks for this one: it fetches the block a second time.
  const blockByHash = await record("block", { block_id: hash });

  const recorded = [];
  for (const scenario of scenarios) {
    const key = keyToLookUp(scenario);
    const exchanges = [];
    if (key !== null) {
      exchanges.push(await viewKey(scenario.account_id, key, hash));
    }
    exchanges.push(
      await resolveAuth(scenario.account_id, scenario.authorization, hash),
    );
    recorded.push({ ...scenario, exchanges });
    console.log(scenario.name);
  }
  return { shared: [status, block, blockByHash], scenarios: recorded };
}

/** Answers no scenario produces, for testing classification on its own. */
async function recordErrors(scenarios: Scenario[]) {
  const { hash } = await finalBlock();
  const find = (name: string) => scenarios.find((s) => s.name === name)!;
  const absent = find("key-absent");
  const unknownBlock = "11111111111111111111111111111111";
  const { accessKey } = parseAccessKeyAuthorization(absent.authorization);
  const key = formatPublicKey(accessKey);
  const query = (params: object) =>
    record("query", { ...params, block_id: hash });

  const errors: Record<string, Exchange> = {
    "unknown-block-key": await viewKey(absent.account_id, key, unknownBlock),
    "unknown-block-call": await resolveAuth("wrap.testnet", "x", unknownBlock),
    "malformed-account-id": await resolveAuth("Bad..Account", "x", hash),
    "unknown-rpc-method": await record("EXPERIMENTAL_no_such_method", {}),
    // `query` answers the same questions without a structured cause. This is
    // why the resolver does not use it.
    "query-key-absent": await query({
      request_type: "view_access_key",
      account_id: absent.account_id,
      public_key: key,
    }),
    "query-no-method": await query({
      request_type: "call_function",
      account_id: "wrap.testnet",
      method_name: "w_resolve_auth",
      args_base64: "e30=",
    }),
  };
  return { errors };
}

interface NestedScenarios {
  graphs: Scenario[];
  verdicts: { name: string; graph: string; derived: object | null }[];
}

/**
 * Deep enough for every finite graph, and one level past the depth cap the
 * cycle is resolved with.
 */
const WALK_DEPTH = 4;

/**
 * Records every request a resolver could make for each graph.
 *
 * Walks the graph itself, one request at a time and with no caps, rather than
 * running the resolver under test: what gets recorded must not depend on the
 * code it is recorded to check. A request the reference makes and this walk
 * did not is reported by the reference's replay as unrecorded.
 */
async function recordNested({ graphs, verdicts }: NestedScenarios) {
  const status = await record("status", []);
  const { block, hash } = await finalBlock();
  const blockByHash = await record("block", { block_id: hash });

  const recorded = [];
  for (const graph of graphs) {
    const exchanges: Exchange[] = [];
    const seen = new Set<string>();
    const once = async (send: () => Promise<Exchange>, key: string) => {
      if (seen.has(key)) {
        return null;
      }
      seen.add(key);
      const exchange = await send();
      exchanges.push(exchange);
      return exchange;
    };

    const walk = async (
      accountId: string,
      authorization: string,
      path: string[],
    ): Promise<void> => {
      const key = keyAt(accountId, authorization, path);
      if (key !== null) {
        await once(
          () => viewKey(accountId, key, hash),
          JSON.stringify(["key", accountId, key]),
        );
      }
      const call = await once(
        () => resolveAuth(accountId, authorization, hash, path),
        JSON.stringify(["call", accountId, authorization, path]),
      );
      if (call === null || path.length >= WALK_DEPTH) {
        return;
      }
      const result = JSON.parse(call.body).result?.result;
      if (!Array.isArray(result)) {
        return;
      }
      let pending;
      try {
        pending = parseAuthorizationResolution(Uint8Array.from(result)).pending;
      } catch (error) {
        if (error instanceof ResolutionParseError) {
          return;
        }
        throw error;
      }
      for (const sub of pending) {
        await walk(sub.accountId, sub.authorization, [accountId, ...path]);
      }
    };

    await walk(graph.account_id, graph.authorization, []);
    recorded.push({ ...graph, exchanges });
    console.log(`${graph.name}: ${exchanges.length} requests`);
  }

  const derived = verdicts.filter((v) => v.derived !== null).length;
  return {
    // Two different numbers, never to be added together or confused: how many
    // graphs testnet answered for, and how many verdicts are compared over
    // them. Some verdicts share a graph under different caps, and the derived
    // ones replace a recorded answer with one testnet never gave.
    graphs_recorded: recorded.length,
    verdicts_defined: {
      over_recorded_answers: verdicts.length - derived,
      derived,
    },
    shared: [status, block, blockByHash],
    graphs: recorded,
    verdicts,
  };
}

const here = (path: string) => new URL(path, import.meta.url);
const all: Scenario[] = JSON.parse(
  readFileSync(here("./scenarios.json"), "utf8"),
);

const session = process.argv[2];
let result: object;
switch (session) {
  case "before-rotation":
    result = await recordScenarios(
      all.filter((s) => s.name !== "key-after-rotation"),
    );
    break;
  case "after-rotation":
    result = await recordScenarios(
      all.filter((s) => s.name === "key-after-rotation"),
    );
    break;
  case "errors":
    result = await recordErrors(all);
    break;
  case "nested":
    result = await recordNested(
      JSON.parse(readFileSync(here("./nested-scenarios.json"), "utf8")),
    );
    break;
  default:
    throw new Error(
      "usage: record.ts before-rotation|after-rotation|errors|nested",
    );
}

writeFileSync(
  here(`../../test/fixtures/testnet/${session}.json`),
  JSON.stringify(
    {
      endpoint: ENDPOINT,
      recorded_at: new Date().toISOString(),
      ...result,
    },
    null,
    2,
  ) + "\n",
);
