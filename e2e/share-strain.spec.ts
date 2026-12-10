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
    const stagePreset = page.locator(".stage-preset");
    await expect(stagePreset).toHaveText("Motion and games");
    await expect(note).toHaveCount(0);
    await expect(page.getByTestId("share-quality")).toBeFocused();

    // From Motion, Text and code comes first, then Saver.
    const strainAt = (lower: string[]) => page.evaluate((l) => {
      const call = (window as unknown as { __streamroom: { shareStrain: unknown; emit(): void } }).__streamroom;
      call.shareStrain = { names: ["Ben"], everyone: true, reason: "bandwidth", lower: l };
      call.emit();
    }, lower);
    await strainAt(["text", "saver"]);
    await expect(note.getByRole("button", { name: /^Switch to/ })).toHaveText(["Switch to Text and code", "Switch to Saver"]);
    await page.getByTestId("share-strain-text").click();
    await expect(stagePreset).toHaveText("Text and code");

    // From Text and code, Saver is the one way down.
    await strainAt(["saver"]);
    await expect(note.getByRole("button", { name: /^Switch to/ })).toHaveText(["Switch to Saver"]);
    await expect(page.getByTestId("share-strain-saver")).toHaveClass(/btn-primary/);
    await page.getByTestId("share-strain-saver").click();
    await expect(stagePreset).toHaveText("Saver");
    await expect(note).toHaveCount(0);
  } finally {
    await context.close();
  }
});

// The banner and a fullscreen share show whichever problem was raised last: this screen's own error
// ("Couldn't open that audio source") or the call's notice; the same one raised again shows again.
test("on a fullscreen share, the newest problem shows, and a repeat shows again", async ({ browser, baseURL }) => {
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
    await page.getByTestId("preset-text").click();
    await expect(page.getByTestId("stop-share")).toBeVisible();
    // Opening another audio source fails from here on.
    await page.evaluate(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("busy", "NotReadableError")); });
    const pickSource = () => page.evaluate(() => {
      const select = document.querySelector<HTMLSelectElement>('select[aria-label="Audio source"]')!;
      select.value = [...select.options].find((o) => o.value !== "browser" && o.value !== "none")!.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const notice = (text: string) => page.evaluate((t) => {
      const call = (window as unknown as { __streamroom: { notice: string | null; emit(): void } }).__streamroom;
      call.notice = t;
      call.emit();
    }, text);
    const sourceError = "Couldn't open that audio source. Check its permission or choose another input.";

    await page.getByRole("button", { name: "Fullscreen" }).click();
    await expect.poll(() => page.evaluate(() => document.fullscreenElement?.classList.contains("stage") ?? false)).toBe(true);
    // The browser is fullscreen a moment before the app renders it, and a problem raised in between counts
    // as already seen. Wait for the app's own fullscreen state.
    await expect(page.getByRole("button", { name: "Exit fullscreen" })).toBeVisible();
    const notes = page.getByTestId("stage-notes");
    await pickSource();
    await expect(notes).toHaveText(sourceError);
    // A newer problem from the call takes over, even with the error still up.
    await notice("Your microphone disconnected.");
    await expect(notes).toHaveText("Your microphone disconnected.");
    await expect(page.getByRole("alert")).toContainText("Your microphone disconnected.");
    // The same error again is news again.
    await expect(notes).toHaveCount(0, { timeout: 10_000 });
    await pickSource();
    await expect(notes).toHaveText(sourceError);
    await expect(page.getByRole("alert")).toContainText(sourceError);
    // A newer notice that clears itself (the mic coming back) falls back to the error in the banner,
    // but that isn't news: it doesn't come back onto the picture.
    await expect(notes).toHaveCount(0, { timeout: 10_000 });
    await notice("Your microphone disconnected.");
    await expect(notes).toHaveText("Your microphone disconnected.");
    await page.evaluate(() => {
      const call = (window as unknown as { __streamroom: { notice: string | null; emit(): void } }).__streamroom;
      call.notice = null;
      call.emit();
    });
    await expect(page.getByTestId("banner")).toContainText(sourceError);
    // Screen readers aren't told the old error again either.
    await expect(page.getByTestId("problem-announcer")).toHaveText("");
    // Checked at once, not retried: an old error put back on the picture would clear itself in 8 s.
    await page.waitForTimeout(500);
    expect(await notes.count()).toBe(0);
    await page.waitForTimeout(1000);
    expect(await notes.count()).toBe(0);
  } finally {
    await context.close();
  }
});
