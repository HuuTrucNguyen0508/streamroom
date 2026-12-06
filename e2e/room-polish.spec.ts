// End-to-end: a friend's screen sound has its own volume, the screen you chose stays on stage when
// another friend starts sharing, chat links open, the tab title counts unread chat, and someone
// who joined without a mic still gets the audio menu.

import { expect, test, type Browser, type Page } from "@playwright/test";

const passphrase = process.env.E2E_HOST_PASSPHRASE ?? "streamroom-test-only";

/** getDisplayMedia returns a moving canvas with a tone, so the share carries sound. */
function fakeScreenWithSound(): void {
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext("2d")!;
    setInterval(() => { ctx.fillStyle = `hsl(${Date.now() % 360},70%,50%)`; ctx.fillRect(0, 0, 1280, 720); }, 40);
    const audio = new AudioContext(), tone = audio.createOscillator(), out = audio.createMediaStreamDestination();
    tone.connect(out);
    tone.start();
    return new MediaStream([...canvas.captureStream(25).getVideoTracks(), ...out.stream.getAudioTracks()]);
  };
}

async function friend(browser: Browser, name: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("pageerror", (err) => console.log(`[${name}] pageerror: ${err.message}`));
  await page.addInitScript(fakeScreenWithSound);
  return page;
}

async function join(page: Page, url: string, name: string, mic = true): Promise<void> {
  await page.goto(url);
  await page.getByLabel("Your name").fill(name);
  const button = page.getByRole("button", { name: mic ? "Join room" : "Join without mic", exact: true });
  await expect(button).toBeEnabled();
  await button.click();
  await expect(page.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible();
}

/** Effects run after the next paint; a person can't press keys faster than that, but a test can. */
function painted(page: Page): Promise<void> {
  return page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done, 50))));
}

async function share(page: Page): Promise<void> {
  await page.getByTestId("share").click();
  await page.getByTestId("preset-text").click();
  await expect(page.getByTestId("stop-share")).toBeVisible();
}

test("screen sound volume, a chosen stage that stays put, chat links and the tab title", async ({ browser, baseURL }) => {
  const ada = await friend(browser, "Ada"), ben = await friend(browser, "Ben"), cy = await friend(browser, "Cy");
  try {
    const host = ada.context().request;
    await host.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL! }, data: { passphrase } });
    const created = await host.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL! }, data: { seats: 3, permanent: true, name: "Movie night" } });
    expect(created.ok()).toBe(true);
    const { id } = (await created.json()) as { id: string };
    const url = `${baseURL}/r/${id}`;

    // Ada joins without a mic: the kept room says its link doesn't expire, and the audio menu is there.
    await join(ada, url, "Ada", false);
    await expect(ada.locator(".empty-body")).toContainText("kept room");
    await expect(ada).toHaveTitle("Movie night · Streamroom");
    await ada.getByRole("button", { name: "Choose microphone and speaker" }).click();
    await expect(ada.getByTestId("room-sounds")).toHaveAttribute("aria-checked", "true");
    await ada.getByTestId("room-sounds").click();
    await expect(ada.getByTestId("room-sounds")).toHaveAttribute("aria-checked", "false");
    await ada.keyboard.press("Escape");

    await join(ben, url, "Ben");
    await join(cy, url, "Cy");

    // Ben shares a screen with sound. Ada turns the sound down; Ben's voice stays where it was.
    await share(ben);
    await expect(ada.getByTestId("stage")).toContainText("Ben is sharing");
    await expect(ada.getByTestId("share-volume")).toBeVisible();
    await ada.getByTestId("share-volume").fill("20");
    await ada.getByTestId("share-mute").click();
    await expect(ada.getByTestId("share-mute")).toHaveAttribute("aria-pressed", "true");
    const volumes = () => ada.evaluate(() => {
      const view = (window as unknown as { __streamroom: { view: { members: { name: string; volume: number; shareVolume: number }[] } } }).__streamroom.view;
      const ben = view.members.find((m) => m.name === "Ben")!;
      return { voice: ben.volume, share: ben.shareVolume, saved: localStorage.getItem("streamroom:volume:ben") };
    });
    await expect.poll(volumes).toEqual({ voice: 1, share: 0, saved: JSON.stringify({ voice: 1, share: 0 }) });
    // Unmuting brings back the level from before the mute.
    await ada.getByTestId("share-mute").click();
    await expect.poll(async () => (await volumes()).share).toBe(0.2);

    // Cy shares: Ada hasn't chosen a screen yet, so Cy's takes the stage.
    await share(cy);
    await expect(ada.getByTestId("stage")).toContainText("Cy is sharing");
    // Ada chooses Ben's screen. When Cy shares again, Ben's stays and Cy's tab lights up.
    await ada.getByRole("tab", { name: "Ben's screen" }).click();
    await expect(ada.getByTestId("stage")).toContainText("Ben is sharing");
    await cy.getByTestId("stop-share").click();
    await share(cy);
    await expect(ada.locator(".toast")).toHaveText("Cy started sharing");
    await expect(ada.getByTestId("stage")).toContainText("Ben is sharing");
    await expect(ada.getByRole("tab", { name: "Cy's screen (new activity)" })).toHaveClass(/is-unseen/);
    await ada.getByRole("tab", { name: "Cy's screen (new activity)" }).click();
    await expect(ada.getByTestId("stage")).toContainText("Cy is sharing");
    await expect(ada.getByRole("tab", { name: "Cy's screen" })).not.toHaveClass(/is-unseen/);

    // A link in chat opens in a new tab; unread chat shows in Ada's tab title.
    await ben.getByTestId("chat-toggle").click();
    await ben.locator(".chat-input").fill("rules are at https://example.com/rules.");
    await ben.keyboard.press("Enter");
    await expect(ada).toHaveTitle("(1) Movie night · Streamroom");
    await ada.getByTestId("chat-toggle").click();
    const link = ada.locator("a.chat-link");
    await expect(link).toHaveAttribute("href", "https://example.com/rules");
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
    await expect(ada).toHaveTitle("Movie night · Streamroom");
    if (process.env.SCREENSHOTS === "1") await ada.screenshot({ path: "docs/screenshots/share-volume.png" });

    // With the pen down on a share and the chat open, Escape closes the chat first, then the pen.
    await ada.getByTestId("draw-toggle").click();
    await expect(ada.getByTestId("draw-toggle")).toHaveAttribute("aria-pressed", "true");
    await painted(ada);
    await ada.keyboard.press("Escape");
    await expect(ada.getByTestId("chat-panel")).toHaveCount(0);
    await expect(ada.getByTestId("draw-toggle")).toHaveAttribute("aria-pressed", "true");
    await painted(ada);
    await ada.keyboard.press("Escape");
    await expect(ada.getByTestId("draw-toggle")).toHaveAttribute("aria-pressed", "false");

    expect((await host.delete(`${baseURL}/api/rooms/${id}`, { headers: { Origin: baseURL! } })).ok()).toBe(true);
  } finally {
    for (const p of [ada, ben, cy]) await p.context().close();
  }
});

test("a call whose room is gone says so instead of reconnecting forever", async ({ browser, baseURL }) => {
  const page = await friend(browser, "Ada");
  try {
    const host = page.context().request;
    await host.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL! }, data: { passphrase } });
    const { id } = (await (await host.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL! }, data: { seats: 2, permanent: true, name: "Gone soon" } })).json()) as { id: string };
    await join(page, `${baseURL}/r/${id}`, "Ada");
    // The host deletes the kept room; every socket into it is refused from now on.
    const deleted = await host.delete(`${baseURL}/api/rooms/${id}`, { headers: { Origin: baseURL! } });
    expect(deleted.ok()).toBe(true);
    await page.evaluate(() => {
      // Drop the socket the way a network blip would.
      const call = (window as unknown as { __streamroom: { sig: { ws: WebSocket | null } } }).__streamroom;
      call.sig.ws?.close();
    });
    await expect(page.getByRole("heading", { name: "This room has ended." })).toBeVisible({ timeout: 30_000 });
  } finally {
    await page.context().close();
  }
});
