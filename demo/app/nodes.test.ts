import { afterEach, describe, expect, it, vi } from "vitest";
import { NODE_TIMEOUT_MS, TESTNET_NODES, testnetClient } from "./nodes";

const tip = (id: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result: "0x10" }));

/** A stand-in for fetch that records each URL asked and lets `answer` decide. */
function stubFetch(answer: (url: string, id: unknown) => Response | Promise<Response>) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    asked.push(url);
    return answer(url, (JSON.parse(String(init?.body)) as { id: unknown }).id);
  });
  return asked;
}

afterEach(() => vi.unstubAllGlobals());

describe("demo testnet nodes", () => {
  it("asks testnet.ckb.dev first, then testnet.ckbapp.dev, over https only", () => {
    expect(TESTNET_NODES).toEqual(["https://testnet.ckb.dev/", "https://testnet.ckbapp.dev/"]);
    expect(NODE_TIMEOUT_MS).toBe(30_000);
  });

  it("reads from the first node while it answers", async () => {
    const asked = stubFetch((_url, id) => tip(id));
    const client = testnetClient();
    expect(await client.getTip()).toBe(16n);
    expect(await client.getTip()).toBe(16n);
    expect(asked).toEqual(["https://testnet.ckb.dev/", "https://testnet.ckb.dev/"]);
  });

  it("falls back to testnet.ckbapp.dev, and stays there, when the first node fails", async () => {
    const asked = stubFetch((url, id) => {
      if (url === "https://testnet.ckb.dev/") throw new TypeError("fetch failed");
      return tip(id);
    });
    const client = testnetClient();
    expect(await client.getTip()).toBe(16n);
    expect(await client.getTip()).toBe(16n);
    // No wss:// URL is ever tried: every request went through fetch, and the second
    // started at the node that answered.
    expect(asked).toEqual([
      "https://testnet.ckb.dev/",
      "https://testnet.ckbapp.dev/",
      "https://testnet.ckbapp.dev/",
    ]);
  });
});
