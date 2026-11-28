import { expect, test } from "@playwright/test";
const passphrase = process.env.E2E_HOST_PASSPHRASE ?? "streamroom-test-only";

// The strain note itself needs a starved link to appear, which a headless run can't make on demand,
// so this sets the call's strain the way sampleStrain would and checks what the sharer gets.
test("the share-strain note: its step-down, and keyboard focus when it goes away", async ({ browser, baseURL }) => {
  const context = await browser.newContext();
  try {
    await context.request.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL! }, data: { passphrase } });
    const { id } = await (await context.request.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL! } })).json();
    const page = await context.newPage();
    await page.goto(`/r/${id}`);
    await page.getByLabel("Your name").fill("Ada");
    await page.getByRole("button", { name: "Join room", exact: true }).click();
    await expect(page.locator('[data-phase="in-call"]')).toBeVisible();
    await page.getByTestId("share").click();
    await page.getByTestId("preset-max").click();
    await expect(page.getByTestId("stop-share")).toBeVisible();
    // The real check runs every 2 s and, with nobody watching, would clear the note set below. Its
    // timer calls this method, so replacing it also holds across the restart a quality change does.
    await page.evaluate(() => { (window as unknown as { __streamroom: { sampleStrain(): Promise<void> } }).__streamroom.sampleStrain = async () => {}; });
    const strain = (on: boolean) => page.evaluate((show) => {
      const call = (window as unknown as { __streamroom: { shareStrain: unknown; emit(): void } }).__streamroom;
      call.shareStrain = show ? { names: ["Ben"], everyone: true, reason: "bandwidth", lower: ["motion", "text"] } : null;
      call.emit();
    }, on);

    await strain(true);
    const note = page.getByTestId("share-strain");
    await expect(note).toContainText("Ben gets your share at lower quality, because Max (4K) needs more than can be sent right now.");
    await expect(page.getByTestId("announcer")).toContainText("Ben gets your share at lower quality");

    // The note clears by itself while a keyboard user is on Dismiss: focus lands on the quality button.
    await page.getByTestId("share-strain-dismiss").focus();
    await strain(false);
    await expect(note).toHaveCount(0);
    await expect(page.getByTestId("share-quality")).toBeFocused();

    // Focus elsewhere is left alone.
    await strain(true);
    await page.getByTestId("chat-toggle").focus();
    await strain(false);
    await expect(page.getByTestId("chat-toggle")).toBeFocused();

    // From Max, both lighter presets are offered; one click picks either.
    await strain(true);
    await expect(note.getByRole("button", { name: /^Switch to/ })).toHaveText(["Switch to Motion and games", "Switch to Text and code"]);
    await page.getByTestId("share-strain-motion").click();
    await expect(page.getByText("You are sharing")).toBeVisible();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __streamroom: { view: { self: { share: { preset: string } | null } } } }).__streamroom.view.self.share?.preset)).toBe("motion");
    await expect(note).toHaveCount(0);
    await expect(page.getByTestId("share-quality")).toBeFocused();
  } finally {
    await context.close();
  }
});
