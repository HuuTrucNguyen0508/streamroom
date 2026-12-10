import { expect, test, type Browser, type BrowserContext } from "@playwright/test";
const passphrase = process.env.E2E_HOST_PASSPHRASE ?? "streamroom-test-only";

// A phone joins: no screen capture, a share sheet, a wake lock, a browser that holds the call's sound
// back until a tap, and (on iPhone) only a video's own fullscreen. Chromium plays the phone; the
// iPhone-only pieces are stubbed in before the app loads.

/** What the stubs saw, read back from the page. */
interface Seen { shared: string[]; wakeLocks: number; videoFullscreen: number }

async function phone(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await context.addInitScript(() => {
    const seen = { shared: [] as string[], wakeLocks: 0, videoFullscreen: 0 };
    Object.assign(window, { __seen: seen, __holdAudio: true });
    // No screen capture, like every phone browser.
    Object.defineProperty(MediaDevices.prototype, "getDisplayMedia", { value: undefined, configurable: true });
    Object.defineProperty(navigator, "share", { configurable: true, value: async (data: ShareData) => { seen.shared.push(data.url ?? ""); } });
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: { request: async () => { seen.wakeLocks++; return { released: false, release: async () => undefined, addEventListener() {} }; } },
    });
    // iPhone Safari: no element fullscreen, only a video's own.
    Object.defineProperty(Element.prototype, "requestFullscreen", { value: undefined, configurable: true });
    Object.defineProperty(Element.prototype, "webkitRequestFullscreen", { value: undefined, configurable: true });
    Object.defineProperty(HTMLVideoElement.prototype, "webkitSupportsFullscreen", { configurable: true, get() { return true; } });
    Object.defineProperty(HTMLVideoElement.prototype, "webkitEnterFullscreen", { configurable: true, value() { seen.videoFullscreen++; } });
    // Hold friends' sound back until the test says a tap happened, as a phone does after a while in the background.
    const held = (el: HTMLMediaElement) => el instanceof HTMLAudioElement && (window as unknown as { __holdAudio: boolean }).__holdAudio;
    const autoplay = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "autoplay")!;
    Object.defineProperty(HTMLMediaElement.prototype, "autoplay", {
      ...autoplay,
      set(this: HTMLMediaElement, on: boolean) { if (!held(this)) autoplay.set!.call(this, on); },
    });
    const play = HTMLMediaElement.prototype.play;
    const players = new Set<HTMLAudioElement>();
    Object.assign(window, { __players: players });
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      if (this instanceof HTMLAudioElement) players.add(this);
      if (this instanceof HTMLAudioElement && (window as unknown as { __holdAudio: boolean }).__holdAudio) {
        return Promise.reject(new DOMException("Tap first", "NotAllowedError"));
      }
      return play.call(this);
    };
  });
  return context;
}

test("a phone watches, shares the invite, keeps the screen on, and taps to hear the call", async ({ browser, baseURL }) => {
  const host = await browser.newContext();
  const mobile = await phone(browser);
  try {
    await host.request.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL! }, data: { passphrase } });
    const { id } = await (await host.request.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL! } })).json();
    const url = `${baseURL}/r/${id}`;

    const ada = await mobile.newPage();
    await ada.goto(url);
    await ada.getByLabel("Your name").fill("Ada");
    await ada.getByRole("button", { name: "Join room", exact: true }).click();
    await expect(ada.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible();
    const seen = () => ada.evaluate(() => (window as unknown as { __seen: Seen }).__seen);

    // Nothing to share from a phone, so no Share button and no promise that her screen lands here.
    await expect(ada.getByTestId("share")).toHaveCount(0);
    await expect(ada.getByText("Share the invite link with your friends.")).toBeVisible();
    expect((await seen()).wakeLocks).toBeGreaterThan(0);

    await ada.getByRole("button", { name: "Share invite link" }).click();
    await expect.poll(async () => (await seen()).shared).toEqual([url]);

    // A desktop friend joins and shares. Ada's browser holds the sound back until she taps.
    const ben = await host.newPage();
    await ben.goto(url);
    await ben.getByLabel("Your name").fill("Ben");
    await ben.getByRole("button", { name: "Join room", exact: true }).click();
    await expect(ben.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible();
    await expect(ben.getByRole("button", { name: "Copy invite link" })).toBeVisible();

    const silent = ada.getByTestId("audio-blocked");
    await expect(silent).toBeVisible();
    await expect(ada.getByText("When a friend shares a screen, it lands here.")).toBeVisible();
    await ada.screenshot({ path: "test-results/phone-audio-blocked.png" });
    await ada.evaluate(() => { (window as unknown as { __holdAudio: boolean }).__holdAudio = false; });
    await silent.getByRole("button", { name: "Play sound" }).tap();
    await expect(silent).toHaveCount(0);

    // Back from the background, the phone has paused the call without telling anyone. Coming back to
    // the tab starts it again, and a refusal brings the note back.
    const interrupt = () => ada.evaluate(() => {
      const w = window as unknown as { __holdAudio: boolean; __players: Set<HTMLAudioElement> };
      w.__holdAudio = true;
      for (const el of w.__players) el.pause();
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await interrupt();
    await expect(silent).toBeVisible();
    // Deafened, there's nothing to hear, so no note; coming back from deafen is the tap that starts it.
    await ada.getByTestId("deafen").tap();
    await expect(silent).toHaveCount(0);
    await ada.evaluate(() => { (window as unknown as { __holdAudio: boolean }).__holdAudio = false; });
    await ada.getByTestId("deafen").tap();
    await expect.poll(() => ada.evaluate(() => [...(window as unknown as { __players: Set<HTMLAudioElement> }).__players].filter((el) => el.srcObject).every((el) => !el.paused))).toBe(true);
    await expect(silent).toHaveCount(0);

    await ben.getByTestId("share").click();
    await ben.getByTestId("preset-text").click();
    await expect(ada.locator(".stage-video")).toBeVisible();
    await ada.getByRole("button", { name: "Fullscreen" }).tap();
    await expect.poll(async () => (await seen()).videoFullscreen).toBe(1);
    await ada.screenshot({ path: "test-results/phone-stage.png" });
    expect(await ada.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await host.close(); await mobile.close(); }
});
