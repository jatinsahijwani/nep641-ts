import { describe, expect, it } from "vitest";

import { ResolveError, RpcResolver } from "../../src/index.js";

import verdicts from "../fixtures/resolver-verdicts.json" with { type: "json" };
import {
  type Exchange,
  altered,
  recording,
  recordings,
  replay,
} from "./replay.js";

/** Which of our kinds may stand for each error of the reference. */
const KINDS: Record<string, string[]> = {
  "AccessKey::FromTheFuture": ["timestamp-in-future"],
  "AccessKey::InvalidChainId": ["chain-id-mismatch"],
  "AccessKey::InvalidPath": ["path-mismatch"],
  "AccessKey::InvalidSignerId": ["signer-id-mismatch"],
  "AccessKey::InvalidSignature": ["invalid-signature"],
  // Kept apart here. `access-key.test.ts` checks which is which.
  "AccessKey::NoFullAccess": [
    "key-absent",
    "key-not-full-access",
    "account-not-found",
  ],
  "Contract::NoResolve": ["no-resolver"],
  // Includes a missing method, which the reference does not recognise.
  "Contract::Panic": ["contract-rejected", "no-resolver"],
  JSON: ["malformed-resolution"],
  // Its default limit is zero, so this is how it refuses any pending entry.
  MaxDepthExceeded: ["pending-unsupported"],
};

async function resolve(name: string, exchanges: Exchange[]) {
  const { accountId, authorization } = recording(name);
  const resolver = await RpcResolver.create(replay(exchanges).transport);
  try {
    const payload = await resolver.resolveAuth(accountId, authorization);
    return { payload, kind: null };
  } catch (error) {
    expect(error).toBeInstanceOf(ResolveError);
    return { payload: null, kind: (error as ResolveError).failure.kind };
  }
}

/** The real reference resolver, given the same bytes. */
describe("agreement with the reference", () => {
  it("covers every recording", () => {
    expect(verdicts.recorded.map(({ name }) => name)).toEqual(
      recordings.map(({ name }) => name),
    );
  });

  it.each(verdicts.recorded)("on $name", async ({ name, payload, error }) => {
    const ours = await resolve(name, recording(name).exchanges);
    expect(ours.payload).toBe(payload);
    if (error !== null) {
      expect(KINDS[error]).toContain(ours.kind);
    }
  });
});

/** Divergences 12 and 13 in SPEC-NOTES, measured on both sides. */
describe("deliberate departures from the reference", () => {
  const LOOKUP = "EXPERIMENTAL_view_access_key";
  const { exchanges, blockHash } = recording("full-access-key");
  const reference = (name: string) =>
    verdicts.derived.find((verdict) => verdict.name === name)!;

  it("refuses a key read from another block, which it accepts", async () => {
    const stale = altered(exchanges, LOOKUP, (response) => ({
      ...response,
      body: response.body.replace(
        blockHash,
        "11111111111111111111111111111111",
      ),
    }));
    expect(reference("stale-key-lookup").payload).toBe("Hello, Near!");
    expect(await resolve("full-access-key", stale)).toEqual({
      payload: null,
      kind: "block-mismatch",
    });
  });

  it("explains a failed lookup differently, with the same verdict", async () => {
    const down = altered(exchanges, LOOKUP, () => ({
      status: 503,
      body: "down",
    }));
    expect(reference("key-lookup-unavailable")).toMatchObject({
      payload: null,
      error: "Contract::NoResolve",
    });
    expect(await resolve("full-access-key", down)).toEqual({
      payload: null,
      kind: "rpc-unavailable",
    });
  });
});
