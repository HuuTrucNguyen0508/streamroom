import { expect, test } from "@playwright/test";
const passphrase = process.env.E2E_HOST_PASSPHRASE ?? "streamroom-test-only";

// The installed app opens the start page. Anyone who joined a kept room finds it there and goes straight back in.
test("a kept room waits on everyone's start page until the host deletes it", async ({ browser, baseURL }) => {
  const host = await browser.newContext(), friend = await browser.newContext();
  try {
    await host.request.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL! }, data: { passphrase } });
    const page = await host.newPage();
    await page.goto("/");
    const keep = page.getByRole("switch", { name: /Keep this room/ });
    await expect(keep).toHaveAttribute("aria-checked", "false");
    await expect(page.getByLabel("Room name")).toHaveCount(0);
    await keep.click();
    await expect(keep).toHaveAttribute("aria-checked", "true");
    await page.getByLabel("Room name").fill("Friday games");
    await page.screenshot({ path: "test-results/keep-room.png" });
    await page.getByRole("button", { name: "Start a kept room" }).click();
    await expect(page).toHaveURL(/\/r\/[\w-]{22}$/);
    const id = new URL(page.url()).pathname.slice(3);
    await expect(page.getByRole("heading", { name: "Friday games" })).toBeVisible();
    await page.getByLabel("Your name").fill("Host");
    await page.getByRole("button", { name: "Join room", exact: true }).click();
    await expect(page.locator("[data-screen=call]")).toBeVisible();

    // A friend joins once from the link...
    const guest = await friend.newPage();
    await guest.goto(`/r/${id}`);
    await guest.getByLabel("Your name").fill("Friend");
    await guest.getByRole("button", { name: "Join without mic" }).click();
    await expect(guest).not.toHaveURL(/\/$/);
    expect(await (await friend.request.get(`${baseURL}/api/rooms`)).status()).toBe(403);

    // ...then opens the app later and finds the room, with the host still inside.
    await guest.goto("/");
    await expect(guest.getByRole("heading", { name: "Welcome back." })).toBeVisible();
    await expect(guest.getByLabel("Host passphrase")).toHaveCount(0);
    const row = guest.getByTestId("your-room");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Friday games");
    await expect(row).toContainText("1 inside");
    await guest.screenshot({ path: "test-results/your-rooms-friend.png" });
    await guest.setViewportSize({ width: 390, height: 844 });
    await guest.screenshot({ path: "test-results/your-rooms-friend-mobile.png", fullPage: true });
    expect(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await guest.setViewportSize({ width: 1440, height: 900 });

    // Starting a new room is still host-only: the form is folded away and asks for the passphrase.
    await guest.getByRole("button", { name: "Start a room as host" }).click();
    await expect(guest.getByLabel("Host passphrase")).toBeVisible();

    await row.getByRole("link", { name: "Join Friday games" }).click();
    await expect(guest).toHaveURL(`${baseURL}/r/${id}`);
    await expect(guest.getByRole("heading", { name: "Friday games" })).toBeVisible();

    // The host sees the room on their own start page and deletes it.
    const hostHome = await host.newPage();
    await hostHome.goto("/");
    const hostRow = hostHome.getByTestId("your-room").filter({ hasText: "Friday games" });
    await expect(hostRow).toBeVisible();
    await hostHome.screenshot({ path: "test-results/your-rooms-host.png" });
    await hostRow.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(hostRow.getByText("The link stops working")).toBeVisible();
    await hostRow.getByRole("button", { name: "Delete room" }).click();
    await expect(hostRow).toHaveCount(0);

    // The friend's start page drops it.
    await guest.goto("/");
    await expect(guest.getByTestId("your-room")).toHaveCount(0);
    await guest.goto(`/r/${id}`);
    await expect(guest.getByText("This room doesn't exist or has expired.")).toBeVisible();
  } finally { await host.close(); await friend.close(); }
});
