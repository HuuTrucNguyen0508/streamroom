// End-to-end: a nudge when you talk on mute, fullscreen that keeps the screen tabs and the room's
// notes, and a microphone that's remembered and recovered.

import { expect, test, type Browser, type Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";

const passphrase = process.env.E2E_HOST_PASSPHRASE ?? "streamroom-test-only";

/** A voice-like buzz (120 Hz with harmonics) in syllables, looped by Chrome as the fake mic. */
function voiceWav(): string {
  const rate = 48_000, seconds = 4;
  const samples = new Int16Array(rate * seconds);
  for (let i = 0; i < samples.length; i++) {
    const t = i / rate;
    let v = 0;
    for (let h = 1; h <= 12; h++) v += Math.sin(2 * Math.PI * 120 * h * t) / h;
    const syllable = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t);
    samples[i] = Math.round(v * syllable * 0.18 * 32767);
  }
  const data = Buffer.from(samples.buffer);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + data.length, 4); header.write("WAVE", 8);
  header.write("fmt ", 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(data.length, 40);
  const path = joinPath(tmpdir(), "streamroom-e2e-voice.wav");
  writeFileSync(path, Buffer.concat([header, data]));
  return path;
}

test.use({
  launchOptions: {
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${voiceWav()}`,
      "--autoplay-policy=no-user-gesture-required",
    ],
  },
});

async function friend(browser: Browser, name: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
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

async function room(page: Page, baseURL: string, seats?: number): Promise<string> {
  const host = page.context().request;
  await host.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL }, data: { passphrase } });
  const res = await host.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL }, data: seats ? { seats } : {} });
  return `${baseURL}/r/${((await res.json()) as { id: string }).id}`;
}

async function share(page: Page): Promise<void> {
  await page.getByTestId("share").click();
  await page.getByTestId("preset-text").click();
  await expect(page.getByTestId("stop-share")).toBeVisible();
}

test("talking on mute brings up a nudge, once per mute, and never while deafened", async ({ browser, baseURL }) => {
  const ada = await friend(browser, "Ada");
  try {
    await join(ada, await room(ada, baseURL!), "Ada");
    const hint = ada.getByTestId("muted-hint");
    // Talking unmuted is just talking.
    await ada.waitForTimeout(2500);
    await expect(hint).toHaveCount(0);
    await ada.keyboard.press("m");
    await expect(hint).toHaveText("You're muted. Press M to talk.", { timeout: 5000 });
    await expect(ada.getByTestId("announcer")).toHaveText("You're muted. Press M to talk.");
    await ada.keyboard.press("m");
    await expect(hint).toHaveCount(0);
    // Deafened on purpose: no nudge, however long the mic hears talking.
    await ada.keyboard.press("d");
    await ada.waitForTimeout(3000);
    await expect(hint).toHaveCount(0);
  } finally {
    await ada.context().close();
  }
});

test("fullscreen keeps the screen tabs and shows who started sharing", async ({ browser, baseURL }) => {
  const ada = await friend(browser, "Ada"), ben = await friend(browser, "Ben"), cy = await friend(browser, "Cy");
  try {
    const url = await room(ada, baseURL!, 3);
    for (const [p, n] of [[ada, "Ada"], [ben, "Ben"], [cy, "Cy"]] as const) await join(p, url, n);
    await share(ada);
    await expect(ben.getByTestId("stage")).toContainText("Ada is sharing");
    const notice = (text: string) => ben.evaluate((t) => {
      const call = (window as unknown as { __streamroom: { notice: string | null; emit(): void } }).__streamroom;
      call.notice = t;
      call.emit();
    }, text);
    // A banner left up from before isn't carried onto the picture...
    await notice("An old problem.");
    await ben.getByRole("button", { name: "Fullscreen" }).click();
    const fullscreen = () => ben.evaluate(() => document.fullscreenElement?.classList.contains("stage") ? "stage" : (document.fullscreenElement?.className ?? null));
    await expect.poll(fullscreen).toBe("stage");
    await ben.waitForTimeout(500);
    expect(await ben.getByTestId("stage-notes").count()).toBe(0);
    // ...but one that comes up during fullscreen shows there, then gets out of the way.
    await notice("A new problem.");
    await expect(ben.getByTestId("stage-notes")).toHaveText("A new problem.");
    await expect(ben.getByTestId("stage-notes")).toHaveCount(0, { timeout: 10_000 });
    // The same problem again is news too: it shows again.
    await notice("A new problem.");
    await expect(ben.getByTestId("stage-notes")).toHaveText("A new problem.");
    await expect(ben.getByTestId("stage-notes")).toHaveCount(0, { timeout: 10_000 });

    // Cy starts sharing: Ben stays on Ada's screen, and the note shows on the picture.
    await share(cy);
    await expect(ben.getByTestId("stage-notes")).toContainText("Cy started sharing");
    await expect(ben.getByTestId("stage")).toContainText("Ada is sharing");
    // The tabs came into fullscreen too: Ben switches without leaving it.
    const tab = ben.getByRole("tab", { name: /Cy's screen/ });
    await expect(tab).toBeVisible();
    await tab.click();
    await expect(ben.getByTestId("stage")).toContainText("Cy is sharing");
    expect(await fullscreen()).toBe("stage");
    // Talking on mute shows on the picture too: the dock is out of sight. Detection from a real mic is the
    // first test's job. Here three friends play the same steady tone, which the browser's echo and noise
    // processing on Ben's mic may damp below the talk threshold on a slow machine, so Ben's meter reads talking.
    await ben.evaluate(() => {
      (window as unknown as { __streamroom: { talkMeter: { instant(): number } | null } }).__streamroom.talkMeter = { instant: () => 1 };
    });
    await ben.keyboard.press("m");
    await expect(ben.getByTestId("stage-notes")).toContainText("You're muted. Press M to talk.", { timeout: 5000 });
    await ben.getByRole("button", { name: "Exit fullscreen" }).click();
    await expect.poll(fullscreen).toBe(null);
  } finally {
    for (const p of [ada, ben, cy]) await p.context().close();
  }
});

test("the mic picked in the lobby is picked again next time, even under a new device id", async ({ browser, baseURL }) => {
  const ada = await friend(browser, "Ada");
  try {
    const url = await room(ada, baseURL!);
    await ada.goto(url);
    const select = ada.locator('select[name="mic"]');
    await expect(select).toBeEnabled();
    const options = await select.locator("option").evaluateAll((els) => els.map((e) => ({ value: (e as HTMLOptionElement).value, label: e.textContent ?? "" })));
    expect(options.length).toBeGreaterThan(1);
    const picked = options[1]!;
    await select.selectOption(picked.value);
    // Remembered once it opens.
    await expect.poll(() => ada.evaluate(() => JSON.parse(localStorage.getItem("streamroom:mic") ?? "null")?.label ?? null)).toBe(picked.label);
    // Chrome hands out new device ids on this reload, so only the name says which mic it was.
    await ada.reload();
    await expect(select).toBeEnabled();
    const chosen = () => select.evaluate((el) => (el as HTMLSelectElement).selectedOptions[0]?.textContent ?? "");
    await expect.poll(chosen).toBe(picked.label);
    // The call opens that mic too.
    const value = await select.inputValue();
    await ada.getByLabel("Your name").fill("Ada");
    await ada.getByRole("button", { name: "Join room", exact: true }).click();
    await expect(ada.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible();
    expect(await ada.evaluate(() => (window as unknown as { __streamroom: { view: { micDeviceId: string | null } } }).__streamroom.view.micDeviceId)).toBe(value);
  } finally {
    await ada.context().close();
  }
});

test("an unplugged mic moves the call to another one and says so", async ({ browser, baseURL }) => {
  const ada = await friend(browser, "Ada"), ben = await friend(browser, "Ben");
  try {
    const url = await room(ada, baseURL!);
    await join(ada, url, "Ada");
    await join(ben, url, "Ben");
    // The browser ends a mic's track when the device goes away.
    await ada.evaluate(() => {
      const call = (window as unknown as { __streamroom: { voice: { raw: MediaStream } } }).__streamroom;
      call.voice.raw.getAudioTracks()[0]!.dispatchEvent(new Event("ended"));
    });
    await expect(ada.getByRole("alert")).toContainText("Your microphone disconnected. Switched to");
    await expect(ada.getByTestId("mute")).toBeVisible();
    // Ben still hears Ada: her seat isn't muted.
    await expect(ben.locator(".seat", { hasText: "Ada" })).not.toHaveClass(/is-muted/);
  } finally {
    for (const p of [ada, ben]) await p.context().close();
  }
});
