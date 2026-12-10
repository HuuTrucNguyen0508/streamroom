// End-to-end: what a sharer sends, per friend. Media comes from Chromium's fake devices; assertions
// read RTCPeerConnection.getStats() inside each page through window.__streamroom.

import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import type { Call } from "../src/web/rtc/call.ts";
import type { PeerStats, StreamStats } from "../src/web/rtc/stats.ts";

interface Friend {
  context: BrowserContext;
  page: Page;
  name: string;
}

async function open(browser: Browser, name: string): Promise<Friend> {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("pageerror", (err) => console.log(`[${name}] pageerror: ${err.message}`));
  return { context, page, name };
}

async function join(f: Friend, url: string): Promise<void> {
  await f.page.goto(url);
  await f.page.getByLabel("Your name").fill(f.name);
  const button = f.page.getByRole("button", { name: "Join room", exact: true });
  await expect(button).toBeEnabled();
  await button.click();
  await expect(f.page.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible();
}

async function newRoom(host: Friend, baseURL: string): Promise<string> {
  if (process.env.E2E_HOST_PASSPHRASE) await host.context.request.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL }, data: { passphrase: process.env.E2E_HOST_PASSPHRASE } });
  await host.page.goto("/?seats=3");
  await expect(host.page).toHaveURL(/\/r\/[A-Za-z0-9_-]{22}$/);
  return host.page.url();
}

function stats(f: Friend): Promise<PeerStats[]> {
  return f.page.evaluate(() => (window as unknown as { __streamroom: { stats(): Promise<PeerStats[]> } }).__streamroom.stats());
}

function find(all: PeerStats[], peerName: string, pick: (s: StreamStats) => boolean): StreamStats | undefined {
  return all.find((p) => p.name === peerName)?.streams.find(pick);
}

const outScreen = (s: StreamStats) => s.direction === "out" && s.kind === "video";
const outScreenAudio = (s: StreamStats) => s.direction === "out" && s.label === "screen audio";

/** Bytes `from` has sent `to` on one stream. */
function sentBytes(from: Friend, to: string, pick: (s: StreamStats) => boolean): () => Promise<number> {
  return async () => find(await stats(from), to, pick)?.bytes ?? 0;
}

/**
 * Frames of `from`'s screen encoded for `to`. A paused sender still sends a few kilobytes of
 * bandwidth probes now and then, so bytes alone can't show that no picture goes out.
 */
function sentFrames(from: Friend, to: string): () => Promise<number> {
  return async () => find(await stats(from), to, outScreen)?.framesEncoded ?? 0;
}

async function expectGrowing(label: string, read: () => Promise<number>): Promise<void> {
  let last = await read();
  await expect.poll(async () => { const now = await read(); const grew = now > last; last = now; return grew; }, { message: label, intervals: [1000], timeout: 20_000 }).toBe(true);
}

/** Waits for a paused sender to settle (frames in flight), then checks it stays put for 3 s. */
async function expectFlat(label: string, read: () => Promise<number>): Promise<void> {
  let last = await read();
  await expect.poll(async () => { const now = await read(); const still = now === last; last = now; return still; }, { message: `${label} settles`, intervals: [1000], timeout: 20_000 }).toBe(true);
  await new Promise((r) => setTimeout(r, 3000));
  expect(await read(), label).toBe(last);
}

test.describe.configure({ mode: "serial" });

test("a Saver share is capped at 2.5 Mbps per viewer", async ({ browser, baseURL }) => {
  const ada = await open(browser, "Ada");
  const ben = await open(browser, "Ben");
  const roomUrl = await newRoom(ada, baseURL!);
  await join(ada, roomUrl);
  await join(ben, roomUrl);
  await ada.page.getByTestId("share").click();
  await ada.page.getByTestId("preset-saver").click();
  await expect(ada.page.getByTestId("stop-share")).toBeVisible();
  await expect.poll(async () => find(await stats(ada), "Ben", outScreen)?.maxBitrateKbps, { timeout: 15_000 }).toBe(2500);
  await expect(ben.page.locator(".stage-preset")).toHaveText("Saver");
  for (const f of [ada, ben]) await f.context.close();
});

test("a sharer sends its picture only to friends with that share on their stage", async ({ browser, baseURL }) => {
  const ada = await open(browser, "Ada");
  const ben = await open(browser, "Ben");
  const cy = await open(browser, "Cy");
  const roomUrl = await newRoom(ada, baseURL!);
  for (const f of [ada, ben, cy]) await join(f, roomUrl);
  for (const f of [ada, ben]) {
    await f.page.getByTestId("share").click();
    await f.page.getByTestId("preset-text").click();
    await expect(f.page.getByTestId("stop-share")).toBeVisible();
  }
  await expect(cy.page.getByRole("tab")).toHaveCount(2);

  await cy.page.getByRole("tab", { name: "Ada's screen" }).click();
  await expectGrowing("Ada sends Cy her picture", sentBytes(ada, "Cy", outScreen));
  await expectFlat("Ben encodes no picture for Cy", sentFrames(ben, "Cy"));
  await expectGrowing("Ada still encodes her picture for Cy", sentFrames(ada, "Cy"));
  // Ada and Ben each have the other's share on stage, so they get each other's picture.
  await expectGrowing("Ada sends Ben her picture", sentBytes(ada, "Ben", outScreen));
  await expectGrowing("Ben sends Ada his picture", sentBytes(ben, "Ada", outScreen));
  // A share's sound still reaches a friend watching another one.
  if (find(await stats(ben), "Cy", outScreenAudio)) await expectGrowing("Ben sends Cy his screen's sound", sentBytes(ben, "Cy", outScreenAudio));
  else console.log("fake capture has no screen audio: skipped the sound check");

  // Hold the watch update so both controls are pressed before Ben can send the first frame.
  await cy.page.evaluate(() => {
    const call = (window as Window & { __streamroom?: Call }).__streamroom;
    if (!call) throw new Error("Call is missing");
    const setWatching = call.setWatching.bind(call);
    let pending: string | null | undefined;
    call.setWatching = (streamId) => { pending = streamId; };
    window.addEventListener("release-watch", () => {
      call.setWatching = setWatching;
      if (pending !== undefined) setWatching(pending);
    }, { once: true });
  });
  await cy.page.getByRole("tab", { name: "Ben's screen" }).click();
  const benFrames = async () => find(await stats(cy), "Ben", (s) => s.direction === "in" && s.kind === "video")?.framesDecoded ?? 0;
  const framesAfterSwitch = await benFrames();
  const video = cy.page.getByTestId("stage").locator("video");
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState)).toBeLessThan(2);
  await cy.page.getByTestId("snapshot").click();
  await cy.page.getByTestId("pop-out").click();
  await cy.page.evaluate(() => window.dispatchEvent(new Event("release-watch")));
  await expect.poll(benFrames).toBeGreaterThan(framesAfterSwitch);
  await expect(cy.page.locator(".toast")).toHaveText("Snapshot posted to chat");
  await expect(cy.page.getByTestId("pop-out")).toHaveAttribute("aria-pressed", "true");
  await cy.page.getByTestId("pop-out").click();
  await expectGrowing("Ben sends Cy his picture", sentBytes(ben, "Cy", outScreen));
  await expectGrowing("Ben encodes his picture for Cy", sentFrames(ben, "Cy"));
  await expectFlat("Ada encodes no picture for Cy", sentFrames(ada, "Cy"));

  for (const f of [ada, ben, cy]) await f.context.close();
});
