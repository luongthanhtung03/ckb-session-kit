/**
 * A test wallet for the live checks: the demo's own CCC picker, unchanged, finds
 * a "UTXO Global Wallet" that this file injects before the page loads. Its CKB
 * signer forwards every call to this Node process, where the smoke funder's
 * private key signs. The key never enters the browser, and the demo has no
 * test hook to enable: production builds run the exact code tested here.
 *
 * Why UTXO Global: CCC's signer for it (`@ckb-ccc/utxo-global`, SignerCkb) asks
 * the extension for the address, the public key and a signed transaction, and
 * builds everything else itself, with the standard secp256k1 lock: the same
 * address as the smoke funder in the scripts. (CCC's Rei signer would also be a
 * CKB one, but it hands the extension's answer back without `Transaction.from`,
 * so it needs a real Rei extension's own return shape.)
 */
import { ccc } from "@ckb-ccc/core";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test as base, chromium, expect, type BrowserContext, type Page } from "@playwright/test";
import { rpcUrl, smokeKeys } from "../../scripts/testnet-lib.js";

/** bigint → hex, both ways across the page boundary (JSON has no bigint). */
const toJson = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? ccc.numToHex(x) : x));

/**
 * The smoke funder's key: from FUNDER_KEY, or the file SMOKE_KEY_FILE names.
 * Never the scripts' default of creating a fresh .env.smoke here: a worktree has
 * none, and new keys would hold nothing.
 */
function funderKey(): string {
  if (!process.env.FUNDER_KEY && !process.env.SMOKE_KEY_FILE) {
    throw new Error("live wallet checks need SMOKE_KEY_FILE=<path to .env.smoke> (or FUNDER_KEY and CREATOR_KEY)");
  }
  return smokeKeys().funderKey;
}

export const client = new ccc.ClientPublicTestnet({ url: rpcUrl() });

/** The wallet in Node: answers what the injected extension is asked. */
export function nodeWallet() {
  const signer = new ccc.SignerCkbPrivateKey(client, funderKey());
  const signed: string[] = [];
  const handle = async (method: string, arg?: string): Promise<string> => {
    switch (method) {
      case "getAccount":
        return toJson([(await signer.getRecommendedAddressObj()).toString()]);
      case "getPublicKey":
        return toJson([{ address: (await signer.getRecommendedAddressObj()).toString(), publicKey: signer.publicKey }]);
      case "signMessage":
        return toJson(await signer.signMessageRaw(JSON.parse(arg!) as string));
      case "signTransaction": {
        const tx = await signer.signOnlyTransaction(ccc.Transaction.from(JSON.parse(arg!)));
        signed.push(tx.hash());
        return toJson(tx);
      }
      default:
        throw new Error(`test wallet: no ${method}`);
    }
  };
  return { signer, handle, signed };
}

/**
 * Runs in the page before any of its scripts: `window.utxoGlobal`, as the
 * extension provides it, on CKB testnet. Bitcoin and Dogecoin signers exist only
 * because CCC lists them; they are never connected.
 */
function injectExtension() {
  const call = (window as unknown as { __ckbLiveWallet: (m: string, a?: string) => Promise<string> }).__ckbLiveWallet;
  const ask = async (m: string, a?: unknown) => JSON.parse(await call(m, a === undefined ? undefined : JSON.stringify(a)));
  const ckbSigner = {
    connect: async () => undefined,
    isConnected: async () => true,
    getNetwork: async () => "nervos_testnet",
    switchNetwork: async () => undefined,
    getAccount: () => ask("getAccount"),
    getPublicKey: () => ask("getPublicKey"),
    signMessage: (message: string) => ask("signMessage", message),
    // A ccc.Transaction: its bigints become hex here, as Transaction.from takes them.
    signTransaction: async (tx: unknown) =>
      JSON.parse(await call("signTransaction", JSON.stringify(tx, (_, x) => (typeof x === "bigint" ? "0x" + x.toString(16) : x)))),
    on: () => undefined,
    removeListener: () => undefined,
  };
  const never = {
    connect: async () => {
      throw new Error("test wallet: CKB only");
    },
    isConnected: async () => false,
    getNetwork: async () => "none",
    on: () => undefined,
    removeListener: () => undefined,
  };
  (window as unknown as { utxoGlobal: unknown }).utxoGlobal = { ckbSigner, bitcoinSigner: never, dogeSigner: never };
}

// --- evidence log ----------------------------------------------------------

/** The repository root: paths below do not depend on where Playwright was started. */
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const LOG_PATH =
  process.env.LOG && process.env.LOG !== "1"
    ? process.env.LOG
    : join(ROOT, `docs/evidence/${new Date().toISOString().slice(0, 10)}-live-demo-deadline.log`);

/** One line to the console and the evidence log. Never a key. */
export function evidence(line: string) {
  const text = `${new Date().toISOString()} ${line}`;
  console.log(text);
  mkdirSync(dirname(LOG_PATH), { recursive: true });
  appendFileSync(LOG_PATH, text + "\n");
}

export const explorer = (h: string) => `https://testnet.explorer.nervos.org/transaction/${h}`;

/** The funder's balance, in CKB, for the log: what a scenario cost. */
export async function balanceOf(signer: ccc.Signer): Promise<bigint> {
  const { script } = await signer.getRecommendedAddressObj();
  let total = 0n;
  for await (const c of client.findCellsByLock(script, null, true)) total += c.cellOutput.capacity;
  return total;
}

// --- fixtures --------------------------------------------------------------

type Fixtures = {
  wallet: ReturnType<typeof nodeWallet>;
  /** Hashes the page sent (send_transaction answers), in order. */
  sent: string[];
};

/**
 * A persistent browser profile (gitignored), so the session keys the demo keeps
 * in IndexedDB outlive a failed run: the next run finds the session on the page
 * and closes it first. Same origin every run: LIVE_PORT is fixed.
 */
export const PROFILE_DIR = join(ROOT, "e2e/live-wallet/.profile");

export const test = base.extend<Fixtures>({
  wallet: async ({}, use) => use(nodeWallet()),
  sent: async ({}, use) => use([]),
  context: async ({ baseURL }, use) => {
    const context: BrowserContext = await chromium.launchPersistentContext(PROFILE_DIR, { baseURL, headless: !process.env.HEADED });
    await use(context);
    await context.close();
  },
  page: async ({ context, wallet, sent }, use) => {
    await context.exposeFunction("__ckbLiveWallet", wallet.handle);
    await context.addInitScript(injectExtension);
    const page: Page = context.pages()[0] ?? (await context.newPage());
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(`uncaught: ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`console.error: ${m.text()}`);
    });
    // Every transaction the page sends, wallet-signed or session-key-signed.
    page.on("response", async (r) => {
      const body = r.request().postData();
      if (!body || !body.includes('"send_transaction"')) return;
      try {
        const json = (await r.json()) as { result?: string } | { result?: string }[];
        for (const one of Array.isArray(json) ? json : [json]) {
          if (one.result && /^0x[0-9a-f]{64}$/.test(one.result) && !sent.includes(one.result)) sent.push(one.result);
        }
      } catch {
        // not JSON: the page logs the failure itself
      }
    });
    await use(page);
    if (errors.length) evidence(`page errors: ${errors.join(" | ")}`);
    expect(errors.filter((e) => e.startsWith("uncaught:")), "uncaught errors in the page").toEqual([]);
  },
});

export { expect };

/** Connects the injected wallet through the demo's own picker, and checks the page shows its address. */
export async function connect(page: Page, wallet: ReturnType<typeof nodeWallet>) {
  const address = (await wallet.signer.getRecommendedAddressObj()).toString();
  const shown = page.locator(`a[href$="${address}"]`).first();
  const button = page.getByRole("button", { name: /connect wallet/ });
  // A profile that connected before reconnects by itself, a moment after the page loads.
  await expect(shown.or(button)).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(2000);
  if (!(await shown.isVisible())) {
    await button.click();
    // CCC's picker (lit elements in shadow roots, which locators pierce): the wallet, then its CKB signer.
    await page.locator("ccc-button", { hasText: "UTXO Global Wallet" }).click();
    await page.locator("ccc-button", { hasText: /^\s*CKB\s*$/ }).click();
  }
  await expect(shown).toBeVisible({ timeout: 30_000 });
  return address;
}
