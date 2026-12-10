// End-to-end: the host removes a friend from the room. The friend sees an end screen instead of
// reconnecting, everyone else sees them leave, and the invite link lets them back in unless the
// room is locked.

import { expect, test, type Browser, type Page } from "@playwright/test";

const passphrase = process.env.E2E_HOST_PASSPHRASE ?? "streamroom-test-only";
const PHONE = { width: 390, height: 844 };

async function friend(browser: Browser, name: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("pageerror", (err) => console.log(`[${name}] pageerror: ${err.message}`));
  return page;
}

async function join(page: Page, url: string, name: string): Promise<void> {
  await page.goto(url);
  await page.getByLabel("Your name").fill(name);
  const button = page.getByRole("button", { name: "Join room", exact: true });
  await expect(button).toBeEnabled();
  await button.click();
  await expect(page.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible();
}

const seat = (page: Page, name: string) => page.getByTestId("seat").filter({ hasText: name });

test("the host removes a friend, who sees why and can come back only while the room is unlocked", async ({ browser, baseURL }) => {
  const ada = await friend(browser, "Ada"), ben = await friend(browser, "Ben"), cy = await friend(browser, "Cy");
  try {
    const host = ada.context().request;
    await host.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL! }, data: { passphrase } });
    const created = await host.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL! }, data: { seats: 4 } });
    expect(created.ok()).toBe(true);
    const { id } = (await created.json()) as { id: string };
    const url = `${baseURL}/r/${id}`;

    await join(ada, url, "Ada");
    await join(ben, url, "Ben");
    await join(cy, url, "Cy");
    await expect(ada.getByTestId("seat")).toHaveCount(3);

    // Only the host gets Remove, and never on their own seat.
    await expect(ada.getByTestId("seat-remove")).toHaveCount(2);
    await expect(seat(ada, "(you)").getByTestId("seat-remove")).toHaveCount(0);
    await expect(cy.getByTestId("seat")).toHaveCount(3);
    await expect(cy.getByTestId("seat-remove")).toHaveCount(0);
    await expect(ben.getByTestId("seat-remove")).toHaveCount(0);

    // A misclick removes nobody: the check comes first, and Cancel or Escape backs out.
    await seat(ada, "Ben").getByTestId("seat-remove").click();
    const check = ada.getByTestId("remove-confirm");
    await expect(check).toHaveText(/Remove Ben\? They can come back with the link unless you lock the room\./);
    await expect(ada.getByTestId("remove-cancel")).toBeFocused();
    await ada.getByTestId("remove-cancel").click();
    await expect(check).toHaveCount(0);
    await expect(seat(ada, "Ben").getByTestId("seat-remove")).toBeFocused();
    await seat(ada, "Ben").getByTestId("seat-remove").click();
    await ada.keyboard.press("Escape");
    await expect(check).toHaveCount(0);
    await expect(ada.getByTestId("seat")).toHaveCount(3);

    await seat(ada, "Ben").getByTestId("seat-remove").click();
    await ada.screenshot({ path: test.info().outputPath("confirm-desktop.png") });
    await ada.getByTestId("remove-confirm-button").click();
    await expect(ada.getByTestId("announcer")).toContainText("Ben was removed.");

    // Ben sees why, and the call doesn't try to reconnect.
    await ben.setViewportSize(PHONE);
    await expect(ben.getByRole("heading", { name: "The host removed you from the room." })).toBeVisible();
    await ben.screenshot({ path: test.info().outputPath("removed-phone.png") });
    await expect(cy.getByTestId("seat")).toHaveCount(2);
    await expect(seat(cy, "Ben")).toHaveCount(0);
    await expect(ada.getByTestId("seat")).toHaveCount(2);
    await ben.waitForTimeout(3000);
    await expect(ada.getByTestId("seat")).toHaveCount(2);
    await expect(ben.getByRole("heading", { name: "The host removed you from the room." })).toBeVisible();

    // The invite link is still the way in: a reload lands on the name screen, and Ben can rejoin.
    await join(ben, url, "Ben");
    await expect(ada.getByTestId("seat")).toHaveCount(3);
    await expect(seat(cy, "Ben")).toHaveCount(1);

    // With the room locked, removing him keeps him out.
    await ada.setViewportSize(PHONE);
    await ada.getByTestId("lock").click();
    await expect(ada.getByTestId("locked-badge")).toBeVisible();
    await seat(ada, "Ben").getByTestId("seat-remove").click();
    await expect(check).toHaveText(/Remove Ben\? The room is locked, so the link won't let them back in\./);
    await expect(check).toBeInViewport({ ratio: 1 });
    await ada.screenshot({ path: test.info().outputPath("confirm-phone.png") });
    await ada.getByTestId("remove-confirm-button").click();
    await expect(ben.getByRole("heading", { name: "The host removed you from the room." })).toBeVisible();
    await expect(cy.getByTestId("seat")).toHaveCount(2);

    await ben.goto(url);
    await expect(ben.getByLabel("Your name")).toBeVisible();
    await expect(ben.locator(".lobby-lede")).toHaveText("The host locked this room. You can join once they unlock it.");
    await expect(ben.getByRole("button", { name: "Join room", exact: true })).toBeDisabled();
    await expect(ada.getByTestId("seat")).toHaveCount(2);

    await seat(ada, "Cy").getByTestId("seat-remove").click();
    await expect(ada.getByTestId("remove-cancel")).toBeFocused();
    await cy.getByTestId("leave").click();
    await expect(check).toHaveCount(0);
    await expect(seat(ada, "Cy")).toHaveCount(0);
    await expect(ada.getByRole("list", { name: "People in the room" })).toBeFocused();
  } finally {
    for (const page of [ada, ben, cy]) await page.context().close();
  }
});
