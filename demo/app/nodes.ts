import { ccc } from "@ckb-ccc/core";

/**
 * The public testnet nodes the pages read and send through (the wallet's client),
 * in the order they are asked. HTTPS only.
 *
 * CCC's default in a browser asks wss://testnet.ckb.dev/ws first. When that
 * handshake stalls (on 1 Dec it took 1.5 to 15 s, and 1 in 10 never completed),
 * the page waits for it, Chrome logs "WebSocket connection to
 * 'wss://testnet.ckb.dev/ws' failed", and only then does CCC move on to HTTPS. The
 * pages make no subscriptions, so nothing needs a WebSocket.
 *
 * testnet.ckb.dev stays first: it is one node, so right after a send it already
 * shows the spent input as spent. testnet.ckbapp.dev is faster but balances over
 * two nodes, and the other one can show a just-spent cell live for up to about
 * 0.5 s (docs/SECURITY-EVIDENCE.md, "Payout contention"), which the paying pages
 * would feel as more retries. It is the fallback.
 */
export const TESTNET_NODES = ["https://testnet.ckb.dev/", "https://testnet.ckbapp.dev/"] as const;

/**
 * Per request, per node: CCC's own default, kept on purpose. These pages send
 * transactions, and a send that times out on one node is sent again to the next;
 * a shorter timeout would turn a slow but accepted send (testnet.ckb.dev took up
 * to 7.6 s on 3 Nov) into a second send. CCC's fallback is sticky, so a node that
 * does not answer costs this once: later requests start at the node that answered.
 */
export const NODE_TIMEOUT_MS = 30_000;

/** The browser's testnet client: TESTNET_NODES in order, NODE_TIMEOUT_MS each. */
export function testnetClient(): ccc.ClientPublicTestnet {
  const [url, ...fallbacks] = TESTNET_NODES;
  // `fallbacks` replaces CCC's default list, which would add the WebSocket back.
  return new ccc.ClientPublicTestnet({ url, fallbacks, timeout: NODE_TIMEOUT_MS });
}
