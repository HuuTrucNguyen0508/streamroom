import { expect, test } from "@playwright/test";
const passphrase = process.env.E2E_HOST_PASSPHRASE ?? "streamroom-test-only";

test("a host keeps a room, finds it on the start page, and deletes it", async ({ browser, baseURL }) => {
  const host = await browser.newContext(), friend = await browser.newContext();
  try {
    await host.request.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL! }, data: { passphrase } });
    const page = await host.newPage();
    await page.goto("/");
    const keep = page.getByRole("switch", { name: /Keep this room/ });
    await expect(keep).toHaveAttribute("aria-checked", "false");
    await keep.click();
    await expect(keep).toHaveAttribute("aria-checked", "true");
    await page.screenshot({ path: "test-results/keep-room.png" });
    await page.getByRole("button", { name: "Start a kept room" }).click();
    await expect(page).toHaveURL(/\/r\/[\w-]{22}$/);
    const id = new URL(page.url()).pathname.slice(3);
    await expect(page.getByText("This link always works")).toBeVisible();

    // A friend with the link sees a normal lobby.
    const guest = await friend.newPage();
    await guest.goto(`/r/${id}`);
    await expect(guest.getByLabel("Your name")).toBeVisible();
    expect(await (await friend.request.get(`${baseURL}/api/rooms`)).status()).toBe(403);

    await page.goto("/");
    const row = page.getByTestId("kept-room").filter({ hasText: id });
    await expect(row).toBeVisible();
    await expect(row.getByLabel("3 seats")).toBeVisible();
    await page.screenshot({ path: "test-results/kept-rooms.png" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: "test-results/kept-rooms-mobile.png", fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });

    await row.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(row.getByText("The link stops working")).toBeVisible();
    await row.getByRole("button", { name: "Delete room" }).click();
    await expect(row).toHaveCount(0);

    await guest.reload();
    await expect(guest.getByText("This room doesn't exist or has expired.")).toBeVisible();
  } finally { await host.close(); await friend.close(); }
});
