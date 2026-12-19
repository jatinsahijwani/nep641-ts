/**
 * Records what a testnet node answers to every request a resolver makes for
 * the scenarios in `scenarios.json`.
 *
 * Run by hand, never by the test suite. See `README.md` in this directory.
 *
 *     npx tsx tools/fixtures/record.ts before-rotation
 *     npx tsx tools/fixtures/record.ts after-rotation
 *     npx tsx tools/fixtures/record.ts errors
 */

import { readFileSync, writeFileSync } from "node:fs";

import {
  AuthorizationParseError,
  formatPublicKey,
  parseAccessKeyAuthorization,
  verifyAccessKeyAuthorization,
} from "../../src/index.js";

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
  try {
    const auth = parseAccessKeyAuthorization(scenario.authorization);
    return auth.msg.chainId === "testnet" &&
      auth.msg.signerId === scenario.account_id &&
      auth.msg.path.length === 0 &&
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

function resolveAuth(accountId: string, blob: string, blockHash: string) {
  const args = JSON.stringify({ path: [], authorization: blob });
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
  default:
    throw new Error("usage: record.ts before-rotation|after-rotation|errors");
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
