/**
 * Runs the recorded scenarios again, live against testnet, and compares each
 * outcome with the verdict the Rust reference gave on that scenario.
 *
 *     npm run live                      run, and compare with the recorded verdicts
 *     npm run live -- --list            print the scenarios as JSON, and exit
 *     npm run live -- --against FILE    compare with the reference run live instead
 *     npm run live -- --endpoint URL    use another testnet endpoint
 *
 * Needs Node and this repository, nothing else. See `README.md` here.
 */

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

import {
  ResolveError,
  type ResolveFailure,
  RpcResolver,
  httpTransport,
} from "../../src/index.js";
import type { RpcTransport } from "../../src/resolver/transport.js";

import pkg from "../../package.json" with { type: "json" };
import verdicts from "../../test/fixtures/resolver-verdicts.json" with { type: "json" };
import afterRotation from "../../test/fixtures/testnet/after-rotation.json" with { type: "json" };
import beforeRotation from "../../test/fixtures/testnet/before-rotation.json" with { type: "json" };
import nested from "../../test/fixtures/testnet/nested.json" with { type: "json" };
import { KINDS } from "../../test/resolver/kinds.js";

const DEFAULT_ENDPOINT = "https://rpc.testnet.fastnear.com";

/** One resolution to run, and what the reference made of it. */
interface Scenario {
  name: string;
  /** `top-level` for the 0.3.0 recordings, `nested` for stage 4. */
  group: "top-level" | "nested";
  account_id: string;
  authorization: string;
  max_depth: number;
  max_sub_authorizations: number;
  expected: Expected;
}

/** A verdict of the reference: a payload, or the error it reported and where. */
interface Expected {
  payload: string | null;
  error: string | null;
  at?: { account_id: string; path: string[] } | null;
}

/**
 * Reference verdicts that cannot be reproduced live, and why. Every verdict
 * in the fixtures is either run or listed here, so the totals add up.
 */
const SKIPPED: Record<string, string> = {
  "key-before-rotation":
    "recorded before its key was deleted on purpose; live it is key-after-rotation",
  "stale-key-lookup":
    "derived: one recorded answer replaced, not something testnet says",
  "key-lookup-unavailable":
    "derived: one recorded answer replaced with an HTTP 503",
  "siblings-relay-unavailable":
    "derived: one recorded answer replaced with an HTTP 503",
  "siblings-key-lookup-unavailable":
    "derived: one recorded answer replaced with an HTTP 503",
};

/**
 * Where this package reports a different error from the reference on
 * purpose, with the same verdict. Only derived verdicts have one, and those
 * are not run live, so this stays empty unless a live answer produces one.
 */
const DEPARTURES = new Set<string>();

function scenarios(): Scenario[] {
  const topLevel = [beforeRotation, afterRotation].flatMap((session) =>
    session.scenarios.map((s) => {
      const verdict = verdicts.recorded.find((v) => v.name === s.name)!;
      return {
        name: s.name,
        group: "top-level" as const,
        account_id: s.account_id,
        authorization: s.authorization,
        max_depth: 0,
        max_sub_authorizations: 0,
        expected: { payload: verdict.payload, error: verdict.error },
      };
    }),
  );
  const nestedScenarios = verdicts.nested.verdicts.map((v) => {
    const graph = nested.graphs.find((g) => g.name === v.graph)!;
    return {
      name: v.name,
      group: "nested" as const,
      account_id: graph.account_id,
      authorization: graph.authorization,
      max_depth: v.max_depth,
      max_sub_authorizations: v.max_sub_authorizations,
      expected: {
        payload: v.payload,
        error: v.error,
        at: v.at && { account_id: v.at.account_id, path: v.at.path },
      },
    };
  });
  return [...topLevel, ...nestedScenarios].filter((s) => !(s.name in SKIPPED));
}

function allVerdictNames(): string[] {
  return [
    ...verdicts.recorded,
    ...verdicts.derived,
    ...verdicts.nested.verdicts,
  ].map((v) => v.name);
}

interface Live {
  payload: string | null;
  failure: ResolveFailure | null;
}

function agrees(expected: Expected, live: Live, name: string): boolean {
  if (live.payload !== expected.payload) {
    return false;
  }
  if (expected.error === null) {
    return true;
  }
  const failure = live.failure!;
  if (DEPARTURES.has(name)) {
    return true;
  }
  if (!(KINDS[expected.error] ?? []).includes(failure.kind)) {
    return false;
  }
  return (
    expected.at == null ||
    (failure.node !== null &&
      failure.node.accountId === expected.at.account_id &&
      JSON.stringify(failure.node.path) === JSON.stringify(expected.at.path))
  );
}

function describe(live: Live): string {
  return live.payload !== null
    ? `accept ${JSON.stringify(live.payload)}`
    : `reject ${live.failure!.kind}`;
}

function describeExpected(expected: Expected): string {
  return expected.payload !== null
    ? `accept ${JSON.stringify(expected.payload)}`
    : `reject ${expected.error}`;
}

function commit(): string {
  try {
    const hash = execSync("git rev-parse --short HEAD", { stdio: "pipe" })
      .toString()
      .trim();
    const dirty =
      execSync("git status --porcelain --untracked-files=no", { stdio: "pipe" })
        .toString()
        .trim() !== "";
    return dirty ? `${hash}, with local modifications` : hash;
  } catch {
    return "unknown commit";
  }
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const list = scenarios();
const missing = allVerdictNames().filter(
  (name) => !(name in SKIPPED) && !list.some((s) => s.name === name),
);
if (missing.length > 0) {
  throw new Error(`verdicts neither run nor skipped: ${missing.join(", ")}`);
}

if (process.argv.includes("--list")) {
  console.log(JSON.stringify(list, null, 2));
  process.exit(0);
}

const endpoint = option("--endpoint") ?? DEFAULT_ENDPOINT;
const againstFile = option("--against");
/** The reference run live, by name, when comparing with it instead. */
const against: Record<string, Expected> | null = againstFile
  ? Object.fromEntries(
      (
        JSON.parse(readFileSync(againstFile, "utf8")) as (Expected & {
          name: string;
        })[]
      ).map((v) => [v.name, v]),
    )
  : null;

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const http = httpTransport(endpoint, { timeoutMs: 30_000 });
let rateLimited = 0;
let lastBlock = "";
/** Waits out rate limiting, which public endpoints apply, and notes the block. */
const transport: RpcTransport = async (request) => {
  for (;;) {
    const response = await http(request);
    if (response.status === 429) {
      rateLimited += 1;
      await sleep(15_000);
      continue;
    }
    if (request.method === "block" && response.status === 200) {
      lastBlock = JSON.parse(response.body).result?.header?.hash ?? "";
    }
    await sleep(250);
    return response;
  }
};

const startedAt = new Date().toISOString();
console.log(`nep641-ts ${pkg.version} (${commit()})`);
console.log(`endpoint  ${endpoint}`);
console.log(`started   ${startedAt}`);
console.log(
  against
    ? `expected  the Rust reference run live, from ${againstFile}`
    : "expected  the Rust reference's verdicts on the recorded answers, test/fixtures/resolver-verdicts.json",
);
console.log("");

const resolvers = new Map<string, RpcResolver>();
const disagreements: string[] = [];
let agreed = 0;
for (const scenario of list) {
  const limits = {
    maxDepth: scenario.max_depth,
    maxSubAuthorizations: scenario.max_sub_authorizations,
  };
  const key = `${limits.maxDepth}/${limits.maxSubAuthorizations}`;
  let resolver = resolvers.get(key);
  if (resolver === undefined) {
    resolver = await RpcResolver.create(transport, limits);
    resolvers.set(key, resolver);
  }

  let live: Live;
  try {
    live = {
      payload: await resolver.resolveAuth(
        scenario.account_id,
        scenario.authorization,
      ),
      failure: null,
    };
  } catch (error) {
    if (!(error instanceof ResolveError)) {
      throw error;
    }
    live = { payload: null, failure: error.failure };
  }

  const expected = against ? against[scenario.name] : scenario.expected;
  if (expected === undefined) {
    throw new Error(`${againstFile} has no verdict for ${scenario.name}`);
  }
  const ok = agrees(expected, live, scenario.name);
  if (ok) {
    agreed += 1;
  } else {
    disagreements.push(scenario.name);
  }
  console.log(
    `${ok ? "agree   " : "DISAGREE"} ${scenario.name.padEnd(34)} ` +
      `caps ${key.padEnd(4)} block ${lastBlock.slice(0, 8)}  ` +
      `live: ${describe(live)}` +
      (ok ? "" : `\n         expected: ${describeExpected(expected)}`),
  );
}

console.log("");
for (const [name, reason] of Object.entries(SKIPPED)) {
  console.log(`skipped  ${name.padEnd(34)} ${reason}`);
}

const topLevel = list.filter((s) => s.group === "top-level").length;
const nestedRun = list.filter((s) => s.group === "nested").length;
const graphs = new Set(
  verdicts.nested.verdicts
    .filter((v) => list.some((s) => s.name === v.name))
    .map((v) => v.graph),
).size;
// The date the run started, in UTC, and the line says so.
const date = `${startedAt.slice(0, 10)} UTC`;
const comparedWith = against
  ? "agreed with the Rust reference run live alongside"
  : "agreed with the verdicts the Rust reference gave on the recorded answers";

console.log("");
if (rateLimited > 0) {
  console.log(`(waited out ${rateLimited} rate-limited answers)`);
}
if (disagreements.length > 0) {
  console.log(
    `Disagreements: ${disagreements.join(", ")}. Chain state may have changed since ` +
      "recording; run the reference live too to tell that apart from a bug " +
      "(tools/live/README.md).",
  );
}
console.log(
  `nep641-ts ${pkg.version} (${commit()}), live on testnet ${date}: ` +
    `${list.length} resolutions run, ${agreed} ${comparedWith}, ` +
    `${disagreements.length} disagreed. ` +
    `${topLevel} top-level, ${nestedRun} nested over ${graphs} recorded graphs; ` +
    `${Object.keys(SKIPPED).length} verdicts not reproducible live were skipped. ` +
    "Reproduce: npm run live",
);
process.exit(disagreements.length === 0 ? 0 : 1);
