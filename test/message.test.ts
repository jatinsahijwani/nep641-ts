import { describe, expect, it } from "vitest";

import {
  type OffchainMessage,
  depth,
  isTopLevel,
  topLevelId,
} from "../src/message.js";
import { rfc3339ToNanos } from "../src/timestamp.js";

const TIMESTAMP = rfc3339ToNanos("2026-08-05T07:28:00.123456789Z");

function message(
  signerId: string,
  path: string[] = [],
): OffchainMessage {
  return {
    chainId: "mainnet",
    signerId,
    path,
    timestamp: TIMESTAMP,
    payload: "Hello, Near!",
  };
}

/**
 * These cases are the ones asserted by the doctests on the corresponding Rust
 * methods, so a divergence here is a divergence from the reference.
 */
describe("isTopLevel", () => {
  it("is true for an empty path", () => {
    // nep641/src/message.rs:102-109
    expect(isTopLevel(message("wallet.near"))).toBe(true);
  });

  it("is false once the message is delegated", () => {
    // nep641/src/message.rs:111-118
    expect(isTopLevel(message("wallet.near", ["v1.signer"]))).toBe(false);
  });
});

describe("depth", () => {
  it("is zero for a top-level authorization", () => {
    // nep641/src/message.rs:130-138
    expect(depth(message("wallet.near"))).toBe(0);
  });

  it("counts the hops to the top-level resolver", () => {
    // nep641/src/message.rs:140-150
    expect(
      depth(message("extension.near", ["wallet.near", "v1.signer"])),
    ).toBe(2);
  });
});

describe("topLevelId", () => {
  it("is the signer when the message is top-level", () => {
    // nep641/src/message.rs:162-170
    expect(topLevelId(message("wallet.near"))).toBe("wallet.near");
  });

  it("is the last path element, since the path is bottom-up", () => {
    // nep641/src/message.rs:172-182. The *last* element, not the first: the
    // path runs direct parent first, top-level resolver last.
    expect(
      topLevelId(message("extension.near", ["wallet.near", "v1.signer"])),
    ).toBe("v1.signer");
  });

  it("is the sole path element at depth 1", () => {
    expect(topLevelId(message("extension.near", ["wallet.near"]))).toBe(
      "wallet.near",
    );
  });
});
