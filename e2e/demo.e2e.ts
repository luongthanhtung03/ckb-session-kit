import { expect, test } from "./fixtures.js";

// Every page, its title line, and the button a visitor starts from.
const PAGES = [
  { path: "/", heading: "self-custody sessions" },
  { path: "/read", heading: "1 CKB per article" },
  { path: "/tokens", heading: "2 tokens per article" },
  { path: "/place", heading: "0.1 CKB a pixel" },
  { path: "/listen", heading: "0.5 CKB a minute" },
  { path: "/subscribe", heading: "2 CKB per 60 blocks" },
];

for (const { path, heading } of PAGES) {
  test(`${path} loads, reads testnet, offers a wallet`, async ({ page }) => {
    const res = await page.goto(path);
    expect(res?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(heading);
    // The live tip in the title bar: the page reached the testnet RPC.
    await expect(page.getByText(/^testnet #[\d,]+$/)).toBeVisible();
    // Present, never clicked: these checks do not touch a wallet.
    await expect(page.getByRole("button", { name: /connect wallet/ })).toBeVisible();
  });
}

test("/read lists the articles, locked until a session pays", async ({ page }) => {
  await page.goto("/read");
  const articles = page.getByRole("article");
  await expect(articles.first()).toBeVisible();
  const n = await articles.count();
  expect(n).toBeGreaterThan(0);
  // Each one has a title and a teaser; the body stays server-side until paid for.
  await expect(articles.getByRole("heading", { level: 3 })).toHaveCount(n);
  await expect(articles.getByRole("button", { name: "open a session to read" })).toHaveCount(n);
});

test("/place rebuilds the board from chain data", async ({ page }) => {
  await page.goto("/place");
  // The board is replayed from the board's transactions on testnet: slow on a cold RPC.
  const status = page.getByText(/# \d+ placement\(s\) · \d+\/1024 squares painted/);
  await expect(status).toBeVisible({ timeout: 75_000 });
  const [, placements, painted] = (await status.innerText()).match(/(\d+) placement\(s\) · (\d+)\//)!;
  expect(Number(placements)).toBeGreaterThan(0);
  expect(Number(painted)).toBeGreaterThan(0);
  const squares = page.locator(".board > .px");
  await expect(squares).toHaveCount(1024);
  // The painted count is what the board draws.
  const coloured = await squares.evaluateAll((els) => els.filter((e) => (e as HTMLElement).style.background).length);
  expect(coloured).toBe(Number(painted));
});

test("/subscribe switches between CKB and the demo token", async ({ page }) => {
  await page.goto("/subscribe");
  const payIn = page.locator("dt", { hasText: "pay in" }).locator("+ dd");
  // CKB is selected (plain text), the token is the button.
  await expect(payIn.getByRole("button", { name: "CKB", exact: true })).toHaveCount(0);
  await payIn.getByRole("button", { name: "demo token" }).click();
  await expect(payIn).toContainText("no CKB ever leaves the cell");
  await expect(payIn.getByRole("button", { name: "demo token" })).toHaveCount(0);
  await payIn.getByRole("button", { name: "CKB", exact: true }).click();
  await expect(payIn).not.toContainText("no CKB ever leaves the cell");
});

test("/ offers a return-by deadline, off by default, refused as the library refuses it", async ({ page }) => {
  await page.goto("/");
  const returnBy = page.locator("dt", { hasText: "return by" }).locator("+ dd");
  // Off: the session opens as before, with no deadline in the command.
  await expect(returnBy.getByRole("button", { name: "off", exact: true })).toHaveCount(0);
  await expect(page.getByText(/--return-by/)).toHaveCount(0);
  await returnBy.getByRole("button", { name: "24 h" }).click();
  await expect(page.locator(".cmdline", { hasText: "session open" })).toContainText("--return-by 24h");
  // openSession needs DEADLINE_MIN_INTERVAL (24) blocks between spends with a deadline.
  await expect(page.getByText(/refused: --return-by needs --interval 24/)).toBeVisible();
  await page.getByRole("button", { name: "set --interval 24" }).click();
  await expect(page.getByText(/^refused:/)).toHaveCount(0);
  await expect(page.locator(".cmdline", { hasText: "session open" })).toContainText("--interval 24");
  // A deadline before expiry is never offered: 1 h greys out for a 61-minute session.
  await page.getByLabel(/--expires/).fill("61");
  await expect(returnBy.getByRole("button", { name: "1 h" })).toBeDisabled();
  await returnBy.getByRole("button", { name: "off" }).click();
  await expect(page.getByText(/--return-by/)).toHaveCount(0);
});

test("/tokens offers a return-by deadline, off by default, with the rate limit it needs", async ({ page }) => {
  await page.goto("/tokens");
  const returnBy = page.locator("dt", { hasText: "return by" }).locator("+ dd");
  const command = page.locator(".cmdline", { hasText: "session open" });
  // Off: the token session opens as before, with no deadline in the command.
  await expect(returnBy.getByRole("button", { name: "off", exact: true })).toHaveCount(0);
  // 300 CKB is what the cell is given; its storage is 282 (290 with a deadline).
  await expect(page.getByText(/held in a cell given 300 CKB \(it needs 282 CKB of storage, 290 CKB with --return-by\)/)).toBeVisible();
  await expect(command).not.toContainText("--return-by");
  await returnBy.getByRole("button", { name: "7 d" }).click();
  // The page sets DEADLINE_MIN_INTERVAL (24) itself, and says the cell's storage grows to 290 CKB.
  await expect(command).toContainText("--interval 24 --return-by 7d");
  await expect(page.getByText(/storage is 290 CKB, not 282 CKB/)).toBeVisible();
  await returnBy.getByRole("button", { name: "off" }).click();
  await expect(command).not.toContainText("--return-by");
});

test("/listen offers a return-by deadline, off by default, and says what the rate limit does to playback", async ({ page }) => {
  await page.goto("/listen");
  const returnBy = page.locator("dt", { hasText: "return by" }).locator("+ dd");
  const command = page.locator(".cmdline", { hasText: "session open" });
  // Off: the listening session opens as before: 168 CKB, no rate limit, no deadline.
  await expect(returnBy.getByRole("button", { name: "off", exact: true })).toHaveCount(0);
  await expect(command).toContainText("--budget 168CKB");
  await expect(command).not.toContainText("--return-by");
  await expect(page.getByText(/# 168 CKB into the session \(153 stay as the cell's own storage, 15 pay for 30 minutes\)/)).toBeVisible();
  await returnBy.getByRole("button", { name: "1 h" }).click();
  // The page sets DEADLINE_MIN_INTERVAL (24) itself, and grows the budget by the cell's 8 CKB.
  await expect(command).toContainText("--budget 176CKB");
  await expect(command).toContainText("--interval 24 --return-by 1h");
  await expect(page.getByText(/# 176 CKB into the session \(161 stay as the cell's own storage, 15 pay for 30 minutes\)/)).toBeVisible();
  await expect(page.getByText(/each minute plays, then playback waits for the next payment/)).toBeVisible();
  await returnBy.getByRole("button", { name: "off" }).click();
  await expect(command).not.toContainText("--return-by");
  await expect(command).toContainText("--budget 168CKB");
});

// The pages poll the chain on their own every 10 s. A node that drops for a moment is not
// an uncaught error: what was last shown stays, and the next poll after it picks up again.
for (const path of ["/read", "/tokens", "/listen"]) {
  test(`${path} keeps its last state when the RPC drops, and recovers`, async ({ page, pageErrors }) => {
    const isPoll = (r: { postData(): string | null }) => r.postData()?.includes('"get_cells"') ?? false;
    await page.goto(path);
    const earned = page.locator("dt", { hasText: "creator" }).locator("+ dd .ok");
    await expect(earned).toHaveText(/\d/);
    const before = await earned.innerText();

    const nodes = /^https:\/\/testnet\.ckb(app)?\.dev\//;
    await page.route(nodes, (r) => r.abort("connectionfailed"));
    // Two polls of the balance fail, so the second one shows the first did not stop them.
    for (let i = 0; i < 2; i++) await page.waitForEvent("requestfailed", { predicate: isPoll, timeout: 30_000 });
    await page.waitForTimeout(1000);
    await expect(earned).toHaveText(before);

    await page.unroute(nodes);
    const answer = await page.waitForResponse((r) => isPoll(r.request()) && r.ok(), { timeout: 30_000 });
    expect((await answer.json()).result.objects).toBeDefined();
    await expect(page.getByText(/^testnet #[\d,]+$/)).toBeVisible();
    await expect(earned).toHaveText(/\d/);

    // The browser's own line for each request this test failed is expected; nothing else is.
    const ours = pageErrors.filter((e) => !/Failed to load resource: net::ERR_CONNECTION_FAILED/.test(e));
    pageErrors.length = 0;
    expect(ours, "errors during the outage").toEqual([]);
  });
}
