import { expect, it, vi } from "vitest";

import { TimestampRangeError } from "../../src/errors.js";
import { checkOffline } from "../../src/resolver/access-key.js";

import { recording } from "./replay.js";

vi.mock("../../src/access-keys.js", async (original) => ({
  ...(await original<typeof import("../../src/access-keys.js")>()),
  verifyAccessKeyAuthorization: () => {
    throw new TimestampRangeError("cannot encode");
  },
}));

it("reports an encoder error as a failed check, not a crash", () => {
  const { accountId, authorization } = recording("full-access-key");
  const node = { accountId, path: [] };
  expect(checkOffline(authorization, "testnet", node)).toEqual({
    ok: false,
    failure: {
      category: "invalid-request",
      kind: "encoding-failure",
      node,
      message: "cannot encode",
    },
  });
});
