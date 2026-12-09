// End-to-end: what a sharer sends, per friend. Media comes from Chromium's fake devices; assertions
// read RTCPeerConnection.getStats() inside each page through window.__streamroom.

import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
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
