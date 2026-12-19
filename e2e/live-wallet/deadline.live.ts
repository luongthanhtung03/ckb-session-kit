import type { Locator, Page } from "@playwright/test";
import { ccc } from "@ckb-ccc/core";
import { demoToken } from "../../demo/app/tokens/token.js";
import { tokenAmount } from "../../src/index.js";
import { balanceOf, client, connect, evidence, expect, explorer, test, type nodeWallet } from "./wallet.js";

/**
 * The return-by deadline and the rate-limit countdown, driven through the demo
 * with a real (test) wallet on testnet: each scenario opens with return-by 1 h,
 * pays once where there is something to pay, checks the countdown holds the pay
 * button and the status shows the deadline, then closes, so the funds come back.
 */

type Wallet = ReturnType<typeof nodeWallet>;

/** The `<dd>` after a `<dt>` with this text. */
const row = (scope: Page | Locator, term: string) => scope.locator("dt", { hasText: term }).locator("+ dd");

/** The log line (newest first) with this text, once it is there; its tx hash when it has one. */
async function logged(page: Page, text: string | RegExp, timeout = 120_000): Promise<string | undefined> {
  const line = page.locator("ul.log > li", { hasText: text }).first();
  await expect(line).toBeVisible({ timeout });
  const link = line.locator("a[href*='/transaction/']");
  if (!(await link.count())) return undefined; // not every line names a transaction
  return (await link.getAttribute("href"))?.split("/").pop();
}

/** No DENY line in the page log: every step the page took was accepted. */
async function noDenials(page: Page) {
  const denied = await page.locator("ul.log > li", { hasText: "DENY" }).allInnerTexts();
  expect(denied, "denied steps in the page log").toEqual([]);
}

/** Waits until the page says this transaction confirmed (it shows the hash shortened, as shared.tsx does). */
const confirmed = (page: Page, hash: string | undefined) =>
  expect(page.locator("ul.log > li", { hasText: `confirmed ${hash!.slice(0, 10)}…${hash!.slice(-8)}` })).toBeVisible({ timeout: 5 * 60_000 });

/** Demo tokens in the wallet. */
async function tokensOf(signer: ccc.Signer): Promise<bigint> {
  const { script } = await signer.getRecommendedAddressObj();
  let total = 0n;
  for await (const c of client.findCellsByLock(script, await demoToken(client), true)) total += tokenAmount(c.outputData);
  return total;
}

function tx(label: string, hash: string | undefined) {
  evidence(`  ${label}: ${hash ?? "(none)"}${hash ? ` ${explorer(hash)}` : ""}`);
  return hash;
}

async function start(page: Page, wallet: Wallet, path: string, name: string, closeButton: string, sent: string[]) {
  evidence(`--- ${name}: ${path}`);
  await page.goto(path);
  const address = await connect(page, wallet);
  await closeLeftover(page, closeButton, sent);
  const before = await balanceOf(wallet.signer);
  evidence(`  wallet ${address} · ${ccc.fixedPointToString(before)} CKB`);
  return before;
}

/** Waits until everything the page sent is committed: the next scenario then never picks a wallet cell this one spent. */
async function settle(sent: string[]) {
  for (const h of sent) {
    const r = await client.waitTransaction(h, 0, 5 * 60_000);
    expect(r?.status, h).toBe("committed");
    evidence(`  committed ${h} in block ${r?.blockNumber}`);
  }
}

async function finish(wallet: Wallet, before: bigint, sent: string[]) {
  await settle(sent);
  const after = await balanceOf(wallet.signer);
  evidence(`  wallet now ${ccc.fixedPointToString(after)} CKB · cost ${ccc.fixedPointToString(before - after)} CKB (payments + fees)`);
}

/**
 * A session left open by an earlier, failed run (its key is in the persistent
 * profile): close it first, so this run starts clean and its funds come back.
 */
async function closeLeftover(page: Page, buttonName: string, sent: string[]) {
  const close = page.getByRole("button", { name: buttonName });
  // The page restores a stored session from IndexedDB just after it loads.
  await page.waitForTimeout(3000);
  if (!(await close.isVisible())) return;
  evidence("  a session from an earlier run is still open: closing it first");
  await expect(close).toBeEnabled({ timeout: 10 * 60_000 });
  await close.click();
  await expect(close).toBeHidden({ timeout: 5 * 60_000 });
  await settle(sent);
  sent.length = 0;
}

/**
 * Records every state the pay button goes through (text, enabled or not), so a
 * moment where it could be clicked before the countdown is seen too, not only
 * the states a poll happens to catch.
 */
async function recordButton(page: Page, selector: string) {
  await page.evaluate((sel) => {
    const seen: string[] = ((window as unknown as { __button: string[] }).__button = []);
    const look = () => {
      const b = Array.from(document.querySelectorAll<HTMLButtonElement>(sel)).find((e) => /run ⏎|for [\d.]+ (CKB|tokens)|next payment|checking|waiting|signing/.test(e.innerText));
      const now = b && `${b.innerText}${b.disabled ? " (disabled)" : " (enabled)"}`;
      if (now && now !== seen[seen.length - 1]) seen.push(now);
    };
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["disabled"] });
    look();
  }, selector);
}

/** The recorded states since the last call. */
const buttonStates = (page: Page) =>
  page.evaluate(() => (window as unknown as { __button: string[] }).__button.splice(0));

/** Nothing sent the button to "enabled" before the countdown started. */
async function expectNeverEnabled(page: Page, when: string) {
  const states = await buttonStates(page);
  evidence(`  button ${when}: ${states.join(" -> ")}`);
  expect(states.filter((s) => s.endsWith("(enabled)")), `pay button enabled ${when}`).toEqual([]);
}

/** The status row for a 1 h deadline: a time, still ahead, "on-chain". */
async function expectDeadlineRow(scope: Page | Locator) {
  const dd = row(scope, "return by");
  await expect(dd).toContainText("funds return to your wallet after this · on-chain");
  const text = (await dd.innerText()).split(" · ")[0];
  evidence(`  status row "return by": ${text}`);
  return text;
}

/**
 * Waits for the rate limit's countdown, checks it holds `button`, and that it
 * counts right: the block `hash` (the newest session cell's transaction) was
 * committed in, plus 24, less the tip the page shows. (The page's tip is polled
 * every 8 s, so just after a commit it can be a block or two behind it, and the
 * countdown then starts above 24: longer, never shorter.)
 */
async function expectCountdown(page: Page, button: Locator, what: string, hash: string | undefined) {
  await expect(button).toHaveText(/^next payment in \d+ blocks? \(~\d+ min\)$/, { timeout: 5 * 60_000 });
  await expect(button).toBeDisabled();
  await expect(page.getByText(/# next payment in \d+ blocks? \(~\d+ min\) · the session lock allows one spend per interval/)).toBeVisible();
  // The button and the tip in one read: both change with the next block.
  const { text, disabled, tip } = await button.evaluate((b) => ({
    text: (b as HTMLButtonElement).innerText,
    disabled: (b as HTMLButtonElement).disabled,
    tip: Number(/testnet #([\d,]+)/.exec(document.body.innerText)![1].replaceAll(",", "")),
  }));
  expect(disabled).toBe(true);
  const born = (await client.getTransaction(hash!))?.blockNumber;
  evidence(`  countdown ${what}: "${text}", button disabled; cell from block ${born}, page tip ${tip}`);
  expect(Number(/in (\d+) block/.exec(text)![1])).toBe(Number(born) + 24 - tip);
}

test("/read: return by 1 h, pay once, countdown holds the button, close", async ({ page, wallet, sent }) => {
  const before = await start(page, wallet, "/read", "pay-per-read", "close session", sent);
  // Articles an earlier run paid for stay readable in this profile: lock them again, so there is one to buy.
  await page.evaluate(() => localStorage.removeItem("ckb-session-kit:pay-per-read:unlocked"));
  await page.reload();
  await connect(page, wallet);

  await row(page, "return by").getByRole("button", { name: "1 h" }).click();
  await expect(page.locator(".cmdline", { hasText: "session open" })).toContainText("--interval 24 --return-by 1h");
  await page.getByRole("button", { name: "open session (1 signature) ⏎" }).click();
  const opened = tx("open", await logged(page, "reading session opened"));

  const status = page.locator("section", { has: page.getByRole("heading", { name: "## session" }) });
  await expectDeadlineRow(status);
  await recordButton(page, "article button");
  const read = page.getByRole("article").first().getByRole("button");
  // Fresh session cells: the first read already waits for the interval.
  await expectCountdown(page, read, "after opening", opened);
  await expectNeverEnabled(page, "before the first countdown");

  await expect(read).toHaveText("read for 1 CKB ⏎", { timeout: 10 * 60_000 });
  await read.click();
  const paid = tx("pay 1 CKB", await logged(page, /paid 1 CKB for/));
  await buttonStates(page); // the click and the signing
  // Once the payment confirms (the second "confirmed" line, after the opening's), its
  // change is a new, young cell: the countdown is back.
  await expect(page.locator("ul.log > li", { hasText: /confirmed 0x/ })).toHaveCount(2, { timeout: 5 * 60_000 });
  const waiting = page.getByRole("article").filter({ has: page.getByRole("button") }).first().getByRole("button");
  await expectCountdown(page, waiting, "after the payment", paid);
  await expectNeverEnabled(page, "between the payment and its countdown");
  await logged(page, /server checked the payment on-chain and released/, 5 * 60_000);
  await expectDeadlineRow(status);

  await page.getByRole("button", { name: "close session" }).click();
  tx("close: sweep", await logged(page, "unspent balance swept back to you", 5 * 60_000));
  tx("close: key cell", await logged(page, "key cell returned to you", 5 * 60_000));
  await expect(page.getByRole("heading", { name: "## open reading session" })).toBeVisible();
  await noDenials(page);
  await finish(wallet, before, sent);
});

test("/place: return by 1 h, paint 1 pixel, countdown holds commit, close", async ({ page, wallet, sent }) => {
  const before = await start(page, wallet, "/place", "place", "close session", sent);

  await row(page, "return by").getByRole("button", { name: "1 h" }).click();
  await expect(page.locator(".cmdline", { hasText: "session open" })).toContainText("--interval 24 --return-by 1h");
  await page.getByRole("button", { name: "open session (1 signature) ⏎" }).click();
  const opened = tx("open", await logged(page, "painting session opened"));

  const status = page.locator("section", { has: page.getByRole("heading", { name: "## session" }) });
  await expectDeadlineRow(status);

  // One square that is not already the selected colour (painting it again would pay for nothing).
  await expect(page.getByText(/# \d+ placement\(s\) · \d+\/1024 squares painted/)).toBeVisible({ timeout: 3 * 60_000 });
  const colour = await page.locator(".swatch.on").evaluate((e) => getComputedStyle(e).backgroundColor);
  const squares = page.locator(".board > .px");
  const i = await squares.evaluateAll((els, c) => els.findIndex((e) => getComputedStyle(e).backgroundColor !== c), colour);
  expect(i).toBeGreaterThanOrEqual(0);
  await squares.nth(i).dispatchEvent("pointerdown");
  await expect(page.getByText("# 1 pixel(s) painted here, not sent: 0.1 CKB in one payment")).toBeVisible();
  evidence(`  painted square (${i % 32}, ${Math.floor(i / 32)})`);

  const commit = page.locator("section", { has: page.getByRole("heading", { name: "## board" }) }).getByRole("button").filter({ hasText: /commit|next payment|checking|waiting|signing/ }).first();
  await recordButton(page, ".row button");
  await expectCountdown(page, commit, "after opening", opened);
  await expectNeverEnabled(page, "before the first countdown");
  await expect(commit).toHaveText("commit 1 pixel(s) for 0.1 CKB ⏎", { timeout: 10 * 60_000 });
  await commit.click();
  const paid = tx("commit 1 pixel", await logged(page, /placed 1 pixel\(s\) for 0\.1 CKB/));
  await buttonStates(page); // the click and the signing
  await expect(page.getByRole("button", { name: "close session" })).toBeEnabled({ timeout: 5 * 60_000 });
  await expectCountdown(page, commit, "after the commit", paid);
  await expectNeverEnabled(page, "between the commit and its countdown");
  await expectDeadlineRow(status);

  await page.getByRole("button", { name: "close session" }).click();
  tx("close: sweep", await logged(page, "unspent balance swept back to you", 5 * 60_000));
  tx("close: key cell", await logged(page, "key cell returned to you", 5 * 60_000));
  await expect(page.getByRole("heading", { name: "## open painting session" })).toBeVisible();
  await noDenials(page);
  await finish(wallet, before, sent);
});

test("/subscribe: return by 1 h, open, deadline in the status, cancel", async ({ page, wallet, sent }) => {
  const before = await start(page, wallet, "/subscribe", "subscribe", "cancel subscription", sent);

  await row(page, "return by").getByRole("button", { name: "1 h" }).click();
  await expect(page.locator(".cmdline", { hasText: "subscribe --price" })).toContainText("--budget 171CKB --return-by 1h");
  await page.getByRole("button", { name: "subscribe (1 signature) ⏎" }).click();
  tx("open", await logged(page, /subscribed · first period paid \(2 CKB\)/));

  const status = page.locator("section", { has: page.getByRole("heading", { name: "## subscription" }) });
  await expectDeadlineRow(status);
  // The creator's server checks it on-chain and serves the notes.
  await expect(row(status, "state")).toContainText("● paid up", { timeout: 5 * 60_000 });
  evidence(`  state: ${await row(status, "state").innerText()}`);
  await expect(page.locator("section", { has: page.getByRole("heading", { name: "## members' notes" }) }).getByRole("article").first()).toHaveClass(/open/);

  const cancel = page.getByRole("button", { name: "cancel subscription" });
  await expect(cancel).toBeEnabled({ timeout: 5 * 60_000 });
  await cancel.click();
  tx("cancel", await logged(page, /cancelled · .* back to your wallet/, 5 * 60_000));
  await expect(cancel).toBeHidden();
  await noDenials(page);
  await finish(wallet, before, sent);
});

test("/: return by 1 h, over-limit refused, pay once, countdown holds the button, RPC drop, close", async ({ page, wallet, sent }) => {
  const before = await start(page, wallet, "/", "session", "close session", sent);
  const address = (await wallet.signer.getRecommendedAddressObj()).toString();

  // Paid to the wallet itself, the one recipient the lock allows, so the payment comes back too.
  await page.getByLabel(/^--allow/).fill(address);
  await row(page, "return by").getByRole("button", { name: "1 h" }).click();
  await page.getByRole("button", { name: "set --interval 24" }).click();
  await expect(page.locator(".cmdline", { hasText: "session open" })).toContainText(/--budget 400CKB --max 100CKB --expires 60m --interval 24 --allow \S+ --return-by 1h/);
  await page.getByRole("button", { name: "open session (1 signature) ⏎" }).click();
  const opened = tx("open", await logged(page, "session opened"));

  const status = page.locator("section", { has: page.getByRole("heading", { name: "## session" }) });
  await expectDeadlineRow(status);
  await expect(row(status, "interval")).toContainText("24 blocks between spends");
  await recordButton(page, "form button[type=submit]");
  const run = page.locator("form button[type=submit]");
  await expectCountdown(page, run, "after opening", opened);
  await expectNeverEnabled(page, "before the first countdown");

  // The node drops while the session waits: the status stays, and only what the user asked for reports it.
  const balance = row(status, "balance").locator(".ok");
  await expect(balance).toHaveText("400 CKB");
  const nodes = /^https:\/\/testnet\.ckb(app)?\.dev\//;
  await page.route(nodes, (r) => r.abort("connectionfailed"));
  for (let i = 0; i < 2; i++) {
    await page.waitForEvent("requestfailed", { predicate: (r) => r.postData()?.includes('"get_cells"') ?? false, timeout: 30_000 });
    await page.waitForTimeout(5000); // past the rest of this poll's requests
  }
  await expect(balance).toHaveText("400 CKB");
  const denied = page.locator("ul.log > li", { hasText: "DENY" });
  await expect(denied).toHaveCount(0);
  await row(status, "balance").getByRole("button", { name: "refresh" }).click();
  await expect(denied).toHaveCount(1);
  await expect(denied.first()).toContainText("Failed to fetch");
  evidence(`  RPC dropped for two polls: balance still ${await balance.innerText()}, nothing logged; "refresh" clicked: ${(await denied.first().innerText()).trim()}`);
  await page.unroute(nodes);
  await expectCountdown(page, run, "after the RPC came back", opened);

  await expect(run).toHaveText("run ⏎", { timeout: 10 * 60_000 });
  await expect(page.getByLabel(/^--to/)).toHaveValue(address);
  const count = sent.length;
  await page.getByLabel(/^--amount/).fill("101");
  await run.click();
  await expect(denied).toHaveCount(2);
  await expect(denied.first()).toContainText("refused in the browser, nothing signed");
  expect(sent.length, "nothing sent for the refused payment").toBe(count);
  evidence(`  pay 101 CKB (max 100): ${(await denied.first().innerText()).trim()}`);

  await page.getByLabel(/^--amount/).fill("61");
  await run.click();
  const paid = tx("pay 61 CKB", await logged(page, "paid 61 CKB"));
  await buttonStates(page); // the clicks and the signing
  await confirmed(page, paid);
  await expectCountdown(page, run, "after the payment", paid);
  await expectNeverEnabled(page, "between the payment and its countdown");
  await expect(balance).toHaveText("339 CKB");
  await expectDeadlineRow(status);

  await page.getByRole("button", { name: "close session" }).click();
  tx("close: sweep", await logged(page, "session swept back to the owner", 5 * 60_000));
  tx("close: key cell", await logged(page, "key cell returned to you", 5 * 60_000));
  await expect(page.getByRole("heading", { name: "## open session" })).toBeVisible();
  await expect(denied).toHaveCount(2);
  await finish(wallet, before, sent);
});

test("/tokens: return by 1 h, pay once, countdown holds the button, close", async ({ page, wallet, sent }) => {
  const before = await start(page, wallet, "/tokens", "pay-per-read in tokens", "close session", sent);
  // As on /read: lock what an earlier run paid for.
  await page.evaluate(() => localStorage.removeItem("ckb-session-kit:pay-per-read-tokens:unlocked"));
  await page.reload();
  await connect(page, wallet);

  const held = await tokensOf(wallet.signer);
  evidence(`  wallet holds ${held} demo tokens`);
  if (held < 2n) {
    await page.getByRole("button", { name: "mint demo tokens ⏎" }).click();
    await confirmed(page, tx("mint 20 tokens", await logged(page, "minted 20 demo tokens")));
  }
  const inSession = held < 2n ? 20n : held < 20n ? held : 20n;

  await row(page, "return by").getByRole("button", { name: "1 h" }).click();
  await expect(page.locator(".cmdline", { hasText: "session open" })).toContainText(`--token ${inSession} --max 5`);
  await expect(page.locator(".cmdline", { hasText: "session open" })).toContainText("--interval 24 --return-by 1h");
  await page.getByRole("button", { name: "open session (1 signature) ⏎" }).click();
  const opened = tx("open", await logged(page, `token session opened with ${inSession} units`));

  const status = page.locator("section", { has: page.getByRole("heading", { name: "## session" }) });
  await expectDeadlineRow(status);
  await recordButton(page, "article button");
  const read = page.getByRole("article").first().getByRole("button");
  await expectCountdown(page, read, "after opening", opened);
  await expectNeverEnabled(page, "before the first countdown");
  await expect(row(status, "tokens").locator(".ok")).toHaveText(`${inSession}`);

  await expect(read).toHaveText("read for 2 tokens ⏎", { timeout: 10 * 60_000 });
  await read.click();
  const paid = tx("pay 2 tokens", await logged(page, /paid 2 tokens for/));
  await buttonStates(page); // the click and the signing
  await confirmed(page, paid);
  const waiting = page.getByRole("article").filter({ has: page.getByRole("button") }).first().getByRole("button");
  await expectCountdown(page, waiting, "after the payment", paid);
  await expectNeverEnabled(page, "between the payment and its countdown");
  await expect(row(status, "tokens").locator(".ok")).toHaveText(`${inSession - 2n}`);
  await logged(page, /server checked the token payment on-chain and released/, 5 * 60_000);
  await expectDeadlineRow(status);

  await page.getByRole("button", { name: "close session" }).click();
  tx("close: sweep", await logged(page, "unspent tokens and CKB swept back to you", 5 * 60_000));
  tx("close: key cell", await logged(page, "key cell returned to you", 5 * 60_000));
  await expect(page.getByRole("heading", { name: "## open token session" })).toBeVisible();
  await noDenials(page);
  await finish(wallet, before, sent);
  const left = await tokensOf(wallet.signer);
  evidence(`  wallet holds ${left} demo tokens (2 paid), in a cell whose CKB is counted in the balance above`);
  expect(left).toBe((held < 2n ? held + 20n : held) - 2n);
});

test("/listen: return by 1 h, play, the meter waits out the countdown, pays a minute, close", async ({ page, wallet, sent }) => {
  const before = await start(page, wallet, "/listen", "pay-per-minute", "close session", sent);
  // Minutes an earlier run paid for stay playable in this profile: forget them, so the meter pays.
  await page.evaluate(() => localStorage.removeItem("ckb-session-kit:listen:paid"));
  await page.reload();
  await connect(page, wallet);

  await row(page, "return by").getByRole("button", { name: "1 h" }).click();
  const command = page.locator(".cmdline", { hasText: "session open" });
  await expect(command).toContainText("--budget 176CKB");
  await expect(command).toContainText("--interval 24 --return-by 1h");
  await page.getByRole("button", { name: "open session (1 signature) ⏎" }).click();
  const opened = tx("open", await logged(page, "listening session opened"));
  await confirmed(page, opened);

  const status = page.locator("section", { has: page.getByRole("heading", { name: "## session" }) });
  await expectDeadlineRow(status);
  await expect(row(status, "spendable").locator(".ok")).toHaveText("15 CKB");

  // Play: the player wants minute 1, but the fresh session cells are younger than the
  // interval, so the meter sends nothing and the status says why.
  const player = page.locator("section", { has: page.getByRole("heading", { name: "## player" }) });
  await player.getByRole("button", { name: "play ⏎" }).click();
  const playerStatus = row(player, "status");
  await expect(playerStatus).toContainText(/waiting for minute 1: the rate limit holds it, next payment in \d+ blocks? \(~\d+ min\)/);
  const hint = status.getByText(/# next payment in \d+ blocks? \(~\d+ min\) · the session lock allows one spend per interval/);
  await expect(hint).toBeVisible();
  const { text, tip } = await hint.evaluate((h) => ({
    text: (h as HTMLElement).innerText,
    tip: Number(/testnet #([\d,]+)/.exec(document.body.innerText)![1].replaceAll(",", "")),
  }));
  const bornOpen = (await client.getTransaction(opened!))?.blockNumber;
  evidence(`  countdown after opening: "${text.trim()}"; player: "${(await playerStatus.innerText()).trim()}"; open cell from block ${bornOpen}, page tip ${tip}`);
  expect(Number(/in (\d+) block/.exec(text)![1])).toBe(Number(bornOpen) + 24 - tip);
  expect(sent, "nothing sent while the rate limit holds").toEqual([opened]);

  // Once the interval has passed, the meter pays minute 1 by itself.
  const paid = tx("pay minute 1", await logged(page, /paid 0\.5 CKB for minute 1 of/, 10 * 60_000));
  const committed = await client.waitTransaction(paid!, 0, 5 * 60_000);
  evidence(`  minute 1 paid in block ${committed?.blockNumber}, ${Number(committed!.blockNumber!) - Number(bornOpen)} blocks after the open (the lock needs 24)`);
  expect(Number(committed!.blockNumber!) - Number(bornOpen)).toBeGreaterThanOrEqual(24);
  await logged(page, /server checked the payment on-chain and released minute 1 of/, 5 * 60_000);
  await expect(playerStatus).toContainText("● playing", { timeout: 60_000 });
  evidence(`  player: "${(await playerStatus.innerText()).trim()}"`);

  // The payment's change is a new, young cell: the countdown is back, and minute 2 waits for it.
  await expect(hint).toBeVisible({ timeout: 5 * 60_000 });
  evidence(`  countdown after the payment: "${(await hint.innerText()).trim()}"`);
  await expect(row(page, "next payment")).toContainText(/rate limit: next payment in \d+ blocks?/, { timeout: 60_000 });
  evidence(`  next payment: "${(await row(page, "next payment").innerText()).trim()}"`);
  await expect(row(status, "spendable").locator(".ok")).toHaveText("14.5 CKB", { timeout: 60_000 });
  await player.getByRole("button", { name: "pause" }).click();
  expect(sent, "one payment only").toEqual([opened, paid]);
  await expectDeadlineRow(status);

  await page.getByRole("button", { name: "close session" }).click();
  tx("close: sweep", await logged(page, "unspent balance swept back to you", 5 * 60_000));
  tx("close: key cell", await logged(page, "key cell returned to you", 5 * 60_000));
  await expect(page.getByRole("heading", { name: "## open listening session" })).toBeVisible();
  await noDenials(page);
  await finish(wallet, before, sent);
});
