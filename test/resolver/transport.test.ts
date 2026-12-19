import { describe, expect, it } from "vitest";

import type { FetchLike, RpcRequest } from "../../src/resolver/transport.js";
import { httpTransport } from "../../src/resolver/transport.js";

const REQUEST: RpcRequest = {
  jsonrpc: "2.0",
  id: "nep641",
  method: "status",
  params: [],
};

describe("httpTransport", () => {
  it("posts the request to the given URL and no other", async () => {
    const calls: Parameters<FetchLike>[] = [];
    const transport = httpTransport("https://rpc.example/key", {
      headers: { authorization: "Bearer secret" },
      fetch: async (...args) => {
        calls.push(args);
        return { status: 200, text: async () => "{}" };
      },
    });

    expect(await transport(REQUEST)).toEqual({ status: 200, body: "{}" });
    expect(calls).toHaveLength(1);

    const [url, init] = calls[0]!;
    expect(url).toBe("https://rpc.example/key");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      "content-type": "application/json",
      authorization: "Bearer secret",
    });
    expect(JSON.parse(init.body)).toEqual(REQUEST);
  });

  it("returns error statuses instead of throwing", async () => {
    const transport = httpTransport("https://rpc.example", {
      fetch: async () => ({ status: 503, text: async () => "<html>" }),
    });
    expect(await transport(REQUEST)).toEqual({ status: 503, body: "<html>" });
  });

  it("rejects when the endpoint does not answer in time", async () => {
    const transport = httpTransport("https://rpc.example", {
      timeoutMs: 5,
      fetch: (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    });
    // AbortSignal.timeout does not keep Node alive by itself.
    const alive = setTimeout(() => {}, 1_000);
    await expect(transport(REQUEST)).rejects.toThrow(/timeout/i);
    clearTimeout(alive);
  });
});
