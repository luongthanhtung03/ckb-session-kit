import type { Locator, Page } from "@playwright/test";
import { ccc } from "@ckb-ccc/core";
import { balanceOf, client, connect, evidence, expect, explorer, test } from "./wallet.js";

/**
 * /subscribe finds an open subscription on-chain, not only in the browser that
 * opened it: open one with return-by 1 h, clear localStorage, reload, and the
 * page still shows it, deadline included, read from the chain; then cancel it,
 * so nothing stays locked. Run alone:
 *
 *   LIVE_WALLET=1 SMOKE_KEY_FILE=... LOG=docs/evidence/<date>-live-demo-subscribe-discovery.log \
 *     npx playwright test -c e2e/live-wallet subscribe-discovery
 */

const row = (scope: Page | Locator, term: string) => scope.locator("dt", { hasText: term }).locator("+ dd");

async function logged(page: Page, text: RegExp, timeout = 120_000): Promise<string | undefined> {
  const line = page.locator("ul.log > li", { hasText: text }).first();
  await expect(line).toBeVisible({ timeout });
  const hash = (await line.locator("a[href*='/transaction/']").getAttribute("href"))?.split("/").pop();
  evidence(`  ${(await line.innerText()).split("\n")[0].trim()}: ${hash ?? "(none)"}${hash ? ` ${explorer(hash)}` : ""}`);
  return hash;
}

async function settle(sent: string[]) {
  for (const h of sent) {
    const r = await client.waitTransaction(h, 0, 5 * 60_000);
    expect(r?.status, h).toBe("committed");
    evidence(`  committed ${h} in block ${r?.blockNumber}`);
  }
}

test("/subscribe: a subscription with a deadline shows from the chain after localStorage is cleared, then cancel", async ({ page, wallet, sent }) => {
  evidence("--- subscribe discovery: /subscribe");
  await page.goto("/subscribe");
  const address = await connect(page, wallet);
  const cancel = page.getByRole("button", { name: "cancel subscription" });
  const status = page.locator("section", { has: page.getByRole("heading", { name: "## subscription" }) });

  // A subscription an earlier run left open: the page finds it on-chain now, so cancel it first.
  await page.waitForTimeout(5000);
  if (await cancel.isVisible()) {
    evidence("  a subscription from an earlier run is still open: cancelling it first");
    await expect(cancel).toBeEnabled({ timeout: 5 * 60_000 });
    await cancel.click();
    await logged(page, /cancelled · .* back to your wallet|nothing left under the subscription/, 5 * 60_000);
    await settle(sent);
    sent.length = 0;
    await page.reload();
    await connect(page, wallet);
  }
  const before = await balanceOf(wallet.signer);
  evidence(`  wallet ${address} · ${ccc.fixedPointToString(before)} CKB`);

  await row(page, "return by").getByRole("button", { name: "1 h" }).click();
  await expect(page.locator(".cmdline", { hasText: "subscribe --price" })).toContainText("--return-by 1h");
  await page.getByRole("button", { name: "subscribe (1 signature) ⏎" }).click();
  const opened = await logged(page, /subscribed · first period paid/);
  const deadline = (await row(status, "return by").innerText()).split(" · ")[0];
  evidence(`  return by (kept in this browser): ${deadline}`);
  // Committed, so the indexer lists it.
  await settle(sent);

  const stored = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("ckb-session-kit:subscribe:")));
  expect(stored.length, "the opening is kept in localStorage").toBeGreaterThan(0);
  await page.evaluate(() => localStorage.clear());
  evidence(`  localStorage cleared (${stored.length} subscribe record(s) among it); reloading`);
  await page.reload();
  await connect(page, wallet);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("ckb-session-kit:subscribe:")))).toEqual([]);

  await expect(status).toBeVisible({ timeout: 60_000 });
  await expect(row(status, "on-chain")).toContainText("1 open subscription for this wallet, read from the chain");
  await expect(row(status, "return by")).toContainText(deadline);
  await expect(row(status, "state")).toContainText("found on-chain, opened from another browser");
  await expect(page.getByRole("button", { name: "subscribe (1 signature) ⏎" })).toBeHidden();
  evidence(`  after reload, no storage: state "${(await row(status, "state").innerText()).trim()}"`);
  evidence(`  return by (read from the chain): ${(await row(status, "return by").innerText()).split(" · ")[0]}`);
  evidence(`  on-chain: ${(await row(status, "on-chain").innerText()).trim()} · balance ${(await row(status, "balance").innerText()).trim()}`);

  await expect(cancel).toBeEnabled({ timeout: 5 * 60_000 });
  await cancel.click();
  const cancelled = await logged(page, /cancelled · .* back to your wallet/, 5 * 60_000);
  await expect(cancel).toBeHidden();
  await settle(sent);
  expect(sent).toEqual(expect.arrayContaining([opened, cancelled]));

  // Nothing left under the subscription's lock with that deadline: the page offers subscribing again.
  await page.reload();
  await connect(page, wallet);
  await expect(page.getByRole("button", { name: "subscribe (1 signature) ⏎" })).toBeVisible({ timeout: 60_000 });
  const after = await balanceOf(wallet.signer);
  evidence(`  wallet now ${ccc.fixedPointToString(after)} CKB · cost ${ccc.fixedPointToString(before - after)} CKB (first period + fees)`);
});
