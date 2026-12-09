// End-to-end: a kept room's board outlives everyone leaving. The host writes on it, the room empties,
// it opens again with the note still there, and then the host clears it for good.

import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

const passphrase = process.env.E2E_HOST_PASSPHRASE ?? "streamroom-test-only";

async function enter(context: BrowserContext, url: string, name: string): Promise<Page> {
  const page = await context.newPage();
  page.on("pageerror", (err) => console.log(`[${name}] pageerror: ${err.message}`));
  await page.goto(url);
  await page.getByLabel("Your name").fill(name);
  const button = page.getByRole("button", { name: "Join without mic", exact: true });
  await expect(button).toBeEnabled();
  await button.click();
  await expect(page.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible();
  await page.getByTestId("board-toggle").click();
  await expect(page.getByTestId("board-panel")).toBeVisible();
  return page;
}

async function emptied(browser: Browser, url: string): Promise<void> {
  const context = await browser.newContext();
  await expect.poll(async () => ((await (await context.request.get(url)).json()) as { members: number }).members).toBe(0);
  await context.close();
}

test("a kept room's board comes back after everyone leaves, until the host clears it", async ({ browser, baseURL }) => {
  const host = await browser.newContext();
  const contexts: BrowserContext[] = [host];
  const fresh = async () => { const c = await browser.newContext(); contexts.push(c); return c; };
  try {
    await host.request.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL! }, data: { passphrase } });
    const created = await host.request.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL! }, data: { seats: 3, permanent: true, name: "Board club" } });
    expect(created.ok()).toBe(true);
    const { id } = (await created.json()) as { id: string };
    const url = `${baseURL}/r/${id}`;
    const peek = `${baseURL}/api/rooms/${id}`;

    // The host writes a note and a checklist item. Everyone sees the board is kept.
    const hostPage = await enter(host, url, "Host");
    await expect(hostPage.getByTestId("board-kept")).toHaveText("This board stays for 7 days after everyone leaves.");
    await hostPage.getByTestId("board-notes").fill("Bring the dice.");
    await hostPage.getByTestId("board-add").fill("Book the table");
    await hostPage.getByTestId("board-add").press("Enter");
    const friendPage = await enter(await fresh(), url, "Friend");
    await expect(friendPage.getByTestId("board-notes")).toHaveValue("Bring the dice.");
    // Only the host may clear it.
    await expect(friendPage.getByTestId("board-clear")).toHaveCount(0);
    await expect(hostPage.getByText("Board changes are waiting to sync.")).toHaveCount(0);

    await friendPage.context().close();
    await hostPage.close();
    await emptied(browser, peek);

    // Someone reopens the room: the board is as they left it.
    const back = await enter(await fresh(), url, "Back");
    await expect(back.getByTestId("board-notes")).toHaveValue("Bring the dice.");
    await expect(back.getByTestId("board-item-text")).toHaveValue("Book the table");
    await back.context().close();
    await emptied(browser, peek);

    // The host comes back first, so they hold host, and clears the board after a check.
    const hostAgain = await enter(host, url, "Host");
    const friendAgain = await enter(await fresh(), url, "Friend");
    await expect(hostAgain.getByTestId("board-notes")).toHaveValue("Bring the dice.");
    await hostAgain.getByTestId("board-clear").click();
    const check = hostAgain.getByTestId("board-clear-confirm");
    await expect(check).toContainText("Clear the board for everyone?");
    await expect(hostAgain.getByTestId("board-clear-cancel")).toBeFocused();
    await hostAgain.screenshot({ path: "test-results/kept-board-clear.png" });
    // Escape backs out of the check without closing the board.
    await hostAgain.keyboard.press("Escape");
    await expect(check).toHaveCount(0);
    await expect(hostAgain.getByTestId("board-panel")).toBeVisible();
    await expect(hostAgain.getByTestId("board-clear")).toBeFocused();
    await expect(hostAgain.getByTestId("board-notes")).toHaveValue("Bring the dice.");

    await hostAgain.getByTestId("board-clear").click();
    await hostAgain.getByTestId("board-clear-yes").click();
    for (const page of [hostAgain, friendAgain]) {
      await expect(page.getByTestId("board-notes")).toHaveValue("");
      await expect(page.getByTestId("board-item-text")).toHaveCount(0);
    }
    // The board still works after a clear.
    await friendAgain.getByTestId("board-notes").fill("Fresh start.");
    await expect(hostAgain.getByTestId("board-notes")).toHaveValue("Fresh start.");
    await friendAgain.getByTestId("board-notes").fill("");
    await expect(hostAgain.getByTestId("board-notes")).toHaveValue("");
    await expect(friendAgain.getByText("Board changes are waiting to sync.")).toHaveCount(0);

    await friendAgain.context().close();
    await hostAgain.close();
    await emptied(browser, peek);

    // Gone for good: the next visit starts with an empty board.
    const last = await enter(await fresh(), url, "Last");
    await expect(last.getByTestId("board-notes")).toHaveValue("");
    await expect(last.getByTestId("board-item-text")).toHaveCount(0);
  } finally {
    for (const c of contexts) await c.close().catch(() => undefined);
  }
});
