// End-to-end: deafen silences the room and tells everyone, and a sharer changes quality mid-share
// without the share restarting for viewers.

import { expect, test, type Browser, type Page } from "@playwright/test";
import type { PeerStats } from "../src/web/rtc/stats.ts";

const passphrase = process.env.E2E_HOST_PASSPHRASE ?? "streamroom-test-only";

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

/** Whether each sound the call plays in this tab is muted, by player ("cue/" is room sounds). */
function players(page: Page): Promise<Record<string, boolean>> {
  return page.evaluate(() => Object.fromEntries([...(window as unknown as { __streamroom: { audio: { players: Map<string, HTMLAudioElement> } } }).__streamroom.audio.players].map(([key, el]) => [key, el.muted])));
}
const voices = async (page: Page) => Object.entries(await players(page)).filter(([key]) => key !== "cue/").map(([, muted]) => muted);

test("deafen silences the room and shows on your seat; quality changes without restarting the share", async ({ browser, baseURL }) => {
  const ada = await friend(browser, "Ada"), ben = await friend(browser, "Ben");
  try {
    const host = ada.context().request;
    await host.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL! }, data: { passphrase } });
    const { id } = (await (await host.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL! } })).json()) as { id: string };
    await join(ada, `${baseURL}/r/${id}`, "Ada");
    // Ada deafens before Ben arrives: his voice must start silent too, as must room sounds.
    await ada.getByTestId("deafen").click();
    await expect(ada.getByTestId("deafen")).toHaveAttribute("aria-pressed", "true");
    await expect(ada.getByTestId("mute")).toHaveAttribute("aria-pressed", "true");
    await join(ben, `${baseURL}/r/${id}`, "Ben");
    const benSeatOnAda = ada.getByTestId("seat").filter({ hasText: "Ben" });
    const adaSeatOnBen = ben.getByTestId("seat").filter({ hasText: "Ada" });
    await expect.poll(() => voices(ada)).toEqual([true]);
    expect((await players(ada))["cue/"]).toBe(true);
    await expect(adaSeatOnBen).toContainText("Deafened");
    // Ben's volume slider for Ada's voice is untouched; Ada's own slider for Ben keeps its level too.
    await expect(benSeatOnAda.locator('input[type="range"]')).toHaveValue("100");

    // D brings her back, with the mic as it was before. Holding it down toggles only once.
    await ada.keyboard.down("d");
    // A held key repeats after the page has re-rendered with the first press.
    await expect(ada.getByTestId("deafen")).toHaveAttribute("aria-pressed", "false");
    await ada.keyboard.down("d"); // An auto-repeat keydown (repeat: true).
    await ada.keyboard.up("d");
    // Give a wrongly handled repeat time to show: a rendered frame later, still not deafened.
    await ada.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done, 100))));
    await expect(ada.getByTestId("deafen")).toHaveAttribute("aria-pressed", "false");
    await expect(ada.getByTestId("mute")).toHaveAttribute("aria-pressed", "false");
    await expect.poll(() => voices(ada)).toEqual([false]);
    await expect(adaSeatOnBen).not.toContainText("Deafened");

    // Ben shares at "Text and code", then switches to "Motion and games" mid-share.
    await ben.getByTestId("share").click();
    await ben.getByTestId("preset-text").click();
    await expect(ada.getByTestId("stage")).toContainText("Text and code");
    const streamId = () => ada.evaluate(() => (window as unknown as { __streamroom: { view: { members: { state: { share: { streamId: string } | null } }[] } } }).__streamroom.view.members[0]!.state.share?.streamId);
    const before = await streamId();
    await ben.getByTestId("share-quality").click();
    await expect(ben.getByTestId("preset-text")).toHaveAttribute("aria-checked", "true");
    await ben.getByTestId("preset-motion").click();
    await expect(ada.getByTestId("stage")).toContainText("Motion and games");
    expect(await streamId()).toBe(before);
    await expect(ada.locator(".toast")).toHaveCount(0);
    // The running share's video cap follows the switch: 12 Mbps.
    await expect
      .poll(async () => {
        const all = await ben.evaluate(() => (window as unknown as { __streamroom: { stats(): Promise<PeerStats[]> } }).__streamroom.stats());
        return all[0]?.streams.find((s) => s.direction === "out" && s.kind === "video")?.maxBitrateKbps;
      })
      .toBe(12_000);
    // Stopping the share with the quality menu open doesn't leave a share menu open behind it.
    await ben.getByTestId("share-quality").click();
    await expect(ben.getByRole("menu", { name: "Share quality" })).toBeVisible();
    await ben.getByTestId("stop-share").click();
    await expect(ben.getByRole("menu")).toHaveCount(0);
  } finally {
    for (const p of [ada, ben]) await p.context().close();
  }
});
