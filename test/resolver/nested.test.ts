/**
 * Recursive resolution, compared with the reference's own resolver over the
 * same recorded bytes.
 *
 * Accept or refuse, and the payload, are compared for every verdict. Which
 * error, and where, is compared only because no graph here admits more than
 * one failure: siblings race, so in a graph where two branches can fail
 * either may be reported. The last block checks that claim instead of
 * trusting it.
 */

import { describe, expect, it } from "vitest";

import {
  type ResolveFailure,
  ResolveError,
  RpcResolver,
} from "../../src/index.js";
import type { RpcTransport } from "../../src/resolver/transport.js";

import { KINDS } from "./kinds.js";
import { exchangesFor, graph, nested, verdicts } from "./nested.js";
import { type Exchange, replay } from "./replay.js";

const reference = verdicts.nested;

/**
 * Where this package reports a different error on purpose. The verdict is
 * the same in every case.
 */
const DEPARTURES: Record<string, Partial<ResolveFailure>> = {
  // SPEC-NOTES: an RPC failure during the key lookup, contract attempt also
  // failed. K has no contract, so the reference reports that.
  "siblings-key-lookup-unavailable": {
    category: "temporary",
    kind: "rpc-unavailable",
    otherAttempt: expect.objectContaining({ kind: "no-resolver" }),
  },
};

interface Outcome {
  payload: string | null;
  failure: ResolveFailure | null;
}

async function resolve(
  name: string,
  transportFor: (exchanges: Exchange[]) => RpcTransport = (e) =>
    replay(e).transport,
): Promise<Outcome> {
  const verdict = nested.verdicts.find((v) => v.name === name)!;
  const { account_id, authorization } = graph(verdict.graph);
  const exchanges = exchangesFor(name);
  const { unexpected } = replay(exchanges);
  const transport = transportFor(exchanges);
  const resolver = await RpcResolver.create(transport, {
    maxDepth: verdict.max_depth,
    maxSubAuthorizations: verdict.max_sub_authorizations,
  });
  try {
    const payload = await resolver.resolveAuth(account_id, authorization);
    expect(unexpected).toEqual([]);
    return { payload, failure: null };
  } catch (error) {
    expect(error).toBeInstanceOf(ResolveError);
    return { payload: null, failure: (error as ResolveError).failure };
  }
}

describe("the nested recordings", () => {
  it("keeps graphs recorded and verdicts compared apart", () => {
    expect(reference.graphs_recorded).toBe(nested.graphs.length);
    expect(nested.graphs_recorded).toBe(nested.graphs.length);
    const derived = nested.verdicts.filter((v) => v.derived !== null).length;
    expect(reference.verdicts_compared).toEqual({
      over_recorded_answers: nested.verdicts.length - derived,
      derived,
    });
    expect(nested.verdicts_defined).toEqual(reference.verdicts_compared);
  });

  it("has a reference verdict for every verdict defined", () => {
    expect(reference.verdicts.map((v) => v.name)).toEqual(
      nested.verdicts.map((v) => v.name),
    );
    for (const ours of nested.verdicts) {
      const theirs = reference.verdicts.find((v) => v.name === ours.name)!;
      expect(theirs).toMatchObject({
        graph: ours.graph,
        max_depth: ours.max_depth,
        max_sub_authorizations: ours.max_sub_authorizations,
        derived: ours.derived !== null,
      });
    }
  });
});

describe("agreement with the reference", () => {
  it.each(reference.verdicts)(
    "on $name",
    async ({ name, payload, error, at }) => {
      const ours = await resolve(name);
      expect(ours.payload).toBe(payload);
      if (error === null) {
        return;
      }
      const failure = ours.failure!;
      // Charged to the same node, bottom-up on both sides.
      expect(failure.node).toEqual({
        accountId: at!.account_id,
        path: at!.path,
      });
      const departure = DEPARTURES[name];
      if (departure !== undefined) {
        expect(failure).toMatchObject(departure);
        return;
      }
      expect(KINDS[error]).toContain(failure.kind);
      if (at!.limit !== null) {
        expect(failure).toMatchObject({ limit: at!.limit });
      }
    },
  );

  it("lists only departures that exist", () => {
    for (const name of Object.keys(DEPARTURES)) {
      const theirs = reference.verdicts.find((v) => v.name === name)!;
      expect(theirs.error).not.toBeNull();
    }
  });
});

describe("expect is compared as a decoded string", () => {
  // The four cases differ in one way each. Shown here as the strings the
  // two sides decode to, which is what is compared.
  it.each([
    ["expect-escaped", "café", "café", true],
    ["expect-astral", "\u{1F600}", "\u{1F600}", true],
    ["expect-key-leaf", "café", "café", true],
    ["expect-nfd", "caf\u00e9", "cafe\u0301", false],
    ["expect-json-whitespace", '{"a":1}', '{"a": 1}', false],
  ])("%s", async (name, expected, received, equal) => {
    const ours = await resolve(name);
    expect(ours.payload !== null).toBe(equal);
    if (!equal) {
      expect(ours.failure).toMatchObject({
        kind: "expect-mismatch",
        expected,
        received,
      });
    }
  });
});

describe("no graph here admits two failures", () => {
  /** Replays with every answer held back a random few milliseconds. */
  const jittered = (exchanges: Exchange[]): RpcTransport => {
    const { transport } = replay(exchanges);
    return async (request) => {
      await new Promise((done) => setTimeout(done, Math.random() * 4));
      return transport(request);
    };
  };

  it.each(reference.verdicts.filter((v) => v.error !== null))(
    "$name fails the same way in any order",
    async ({ name }) => {
      const first = await resolve(name);
      for (let run = 0; run < 10; run += 1) {
        const again = await resolve(name, jittered);
        expect(again.failure?.kind).toBe(first.failure?.kind);
        expect(again.failure?.node).toEqual(first.failure?.node);
      }
    },
  );
});
