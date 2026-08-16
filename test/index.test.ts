import { describe, expect, it } from "vitest";

import { NEP641_VERSION } from "../src/index.js";

describe("package entry point", () => {
  it("reports the NEP-641 version it implements", () => {
    // `Version: 1.0.0` in the NEP front matter, neps/nep-0641.md:9
    expect(NEP641_VERSION).toBe("1.0.0");
  });
});
