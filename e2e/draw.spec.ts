// End-to-end: viewers and the sharer draw on a shared screen, and the ink stays until its author takes
// it back. Reads the pixels of each page's draw canvas, so it checks what people actually see.

import { expect, test, type Page } from "@playwright/test";

const passphrase = process.env.E2E_HOST_PASSPHRASE ?? "streamroom-test-only";

async function join(page: Page, url: string, name: string): Promise<void> {
  await page.goto(url);
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Join room", exact: true }).click();
  await expect(page.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible();
}

/** How many pixels on the page's draw canvas have anything painted on them. */
function painted(page: Page): Promise<number> {
  return page.getByTestId("draw-layer").evaluate((el) => {
    const c = el as HTMLCanvasElement;
    const data = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) n++;
    return n;
  });
}

/** Pick up the pen and hover until `watcher` sees our pointer, so the pen's handlers are live. */
async function penUp(page: Page, watcher: Page): Promise<void> {
  await page.getByTestId("draw-toggle").click();
  await expect(page.getByTestId("draw-toggle")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("draw-layer")).toHaveCSS("pointer-events", "auto");
  await expect(page.getByTestId("pen-reconnecting")).toHaveCount(0);
  const before = await painted(watcher);
  const box = (await page.getByTestId("draw-layer").boundingBox())!;
  let dx = 0;
  await expect
    .poll(
      async () => {
        dx = (dx + 7) % 40;
        await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 4);
        return (await painted(watcher)) - before;
      },
      { message: "the other side sees our pointer" },
    )
    .toBeGreaterThan(50);
}

/** Drag a wave across the stage, `row` (0–1) of the way down. */
async function scribble(page: Page, row: number): Promise<void> {
  const box = (await page.getByTestId("draw-layer").boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height * row;
  await page.mouse.move(cx - 150, cy);
  await page.mouse.down();
  for (let i = 0; i <= 30; i++) await page.mouse.move(cx - 150 + i * 10, cy + Math.sin(i / 3) * 30);
  await page.mouse.up();
}

/** Off the picture, so our pointer leaves everyone's screens and only ink is left. */
async function away(page: Page): Promise<void> {
  await page.mouse.move(5, 5);
}

test("ink on a shared screen stays until its author takes it back, and the sharer can clear it all", async ({ browser, baseURL }) => {
  const adaCtx = await browser.newContext();
  const benCtx = await browser.newContext();
  const cyCtx = await browser.newContext();
  try {
    await adaCtx.request.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL! }, data: { passphrase } });
    const { id } = await (await adaCtx.request.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL! } })).json();
    const ada = await adaCtx.newPage();
    const ben = await benCtx.newPage();
    const cy = await cyCtx.newPage();
    for (const [p, n] of [[ada, "Ada"], [ben, "Ben"], [cy, "Cy"]] as const) p.on("pageerror", (e) => console.log(`[${n}] pageerror: ${e.message}`));
    await join(ada, `/r/${id}`, "Ada");
    await join(ben, `/r/${id}`, "Ben");

    await ada.getByTestId("share").click();
    await ada.locator('[data-testid^="preset-"]').first().click();
    await expect(ben.getByTestId("draw-toggle")).toBeVisible();
    await expect.poll(() => ben.locator(".stage-frame video").evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);

    // Before the pen is up, the canvas lets clicks through, and there's nothing to undo.
    await expect(ben.getByTestId("draw-layer")).toHaveCSS("pointer-events", "none");
    await expect(ben.getByTestId("draw-undo")).toHaveCount(0);
    await penUp(ben, ada);

    await scribble(ben, 0.3);
    await away(ben);
    await expect.poll(() => painted(ada), { message: "Ada sees Ben's stroke" }).toBeGreaterThan(2000);
    await expect.poll(() => painted(ben), { message: "Ben sees his own stroke" }).toBeGreaterThan(2000);
    // Ben's pointer leaves Ada's picture a moment after he moves off it: count the ink once it has.
    let oneStroke = 0;
    await expect
      .poll(
        async () => {
          const was = oneStroke;
          oneStroke = await painted(ada);
          return oneStroke === was;
        },
        { message: "Ada's picture settles to the ink alone", intervals: [250] },
      )
      .toBe(true);

    // Well past when strokes used to fade, it's all still there.
    await ada.waitForTimeout(4500);
    expect(await painted(ada)).toBeGreaterThanOrEqual(oneStroke - 50);
    await ada.screenshot({ path: "test-results/draw-sharer.png" });

    // Cy joins late and gets the ink drawn so far from Ada.
    await join(cy, `/r/${id}`, "Cy");
    await expect.poll(() => cy.locator(".stage-frame video").evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);
    await expect.poll(() => painted(cy), { message: "Cy, late, sees Ben's stroke" }).toBeGreaterThan(2000);

    // Cy draws: it reaches Ben through Ada, the share's owner.
    await penUp(cy, ada);
    await scribble(cy, 0.7);
    await away(cy);
    await expect.poll(() => painted(ben), { message: "Ben sees Cy's stroke" }).toBeGreaterThan(oneStroke + 1500);

    // Undo and Clear show for the ink you have, pen up or down. Ben draws a second stroke and undoes it with Ctrl+Z.
    await scribble(ben, 0.5);
    await away(ben);
    const withSecond = await painted(cy);
    await ben.evaluate(() => new Promise(requestAnimationFrame));
    await ben.keyboard.press("Control+z");
    await expect.poll(() => painted(cy), { message: "Ben's Ctrl+Z reaches Cy" }).toBeLessThan(withSecond - 1000);
    // Then the button takes back the first.
    await ben.getByTestId("draw-undo").click();
    await expect.poll(() => painted(ada), { message: "Only Cy's ink is left on Ada" }).toBeLessThan(oneStroke + 1000);
    await expect(ben.getByTestId("draw-undo")).toHaveCount(0);
    expect(await painted(ada)).toBeGreaterThan(1000);

    // Cy clears hers: nobody's ink left.
    await cy.getByTestId("draw-clear").click();
    await expect.poll(() => painted(ben), { message: "Cy's clear reaches Ben" }).toBe(0);

    // The sharer draws on their own preview, Ben draws too, and the sharer clears all of it.
    await expect(ada.getByTestId("draw-wipe")).toHaveCount(0);
    await penUp(ada, ben);
    await scribble(ada, 0.3);
    await scribble(ben, 0.6);
    await away(ada);
    await away(ben);
    await expect.poll(() => painted(cy), { message: "Cy sees both strokes" }).toBeGreaterThan(4000);
    // Ben can't clear Ada's ink.
    await expect(ben.getByTestId("draw-wipe")).toHaveCount(0);
    await ada.getByTestId("draw-wipe").click();
    for (const [p, n] of [[ada, "Ada"], [ben, "Ben"], [cy, "Cy"]] as const) await expect.poll(() => painted(p), { message: `${n} sees it all cleared` }).toBe(0);

    // Esc puts the pen down.
    await ada.keyboard.press("Escape");
    await expect(ada.getByTestId("draw-toggle")).toHaveAttribute("aria-pressed", "false");
  } finally {
    await adaCtx.close();
    await benCtx.close();
    await cyCtx.close();
  }
});

test("shows a calm reload note when a peer sends legacy pre-v2 draw frames", async ({ browser, baseURL }) => {
  const adaCtx = await browser.newContext();
  const benCtx = await browser.newContext();
  try {
    // Capture Ben's real WebRTC "draw" channel and suppress v2 `hi` so Ben behaves like an older `main` tab.
    await benCtx.addInitScript(() => {
      const tracked: { dc: RTCDataChannel; share: string }[] = [];
      (window as unknown as { __drawChannels: typeof tracked }).__drawChannels = tracked;
      const origSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data: unknown) {
        if (this.label === "draw" && typeof data === "string") {
          try {
            const m = JSON.parse(data) as { t?: unknown; s?: unknown };
            if (m.t === "hi") return;
            if (typeof m.s === "string" && !tracked.some((e) => e.dc === this)) tracked.push({ dc: this, share: m.s });
          } catch {
            // ignore
          }
        }
        return (origSend as (d: unknown) => void).call(this, data);
      };
    });

    await adaCtx.request.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL! }, data: { passphrase } });
    const { id } = await (await adaCtx.request.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL! } })).json();
    const ada = await adaCtx.newPage();
    const ben = await benCtx.newPage();
    for (const [p, n] of [[ada, "Ada"], [ben, "Ben"]] as const) p.on("pageerror", (e) => console.log(`[${n}] pageerror: ${e.message}`));
    await join(ada, `/r/${id}`, "Ada");
    await join(ben, `/r/${id}`, "Ben");

    await ada.getByTestId("share").click();
    await ada.locator('[data-testid^="preset-"]').first().click();
    await expect(ben.getByTestId("draw-toggle")).toBeVisible();
    await expect.poll(() => ben.locator(".stage-frame video").evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);

    // Hover once so Ben learns Ada's member id on the live draw channel, then send a legacy main-format stroke.
    await penUp(ben, ada);
    await ben.evaluate(() => {
      const channels = (window as unknown as { __drawChannels: { dc: RTCDataChannel; share: string | null }[] }).__drawChannels;
      const hit = channels.find((c) => c.dc.readyState === "open" && c.share);
      if (!hit || !hit.share) throw new Error("missing open draw channel");
      hit.dc.send(JSON.stringify({ t: "down", s: hit.share, x: 0.4, y: 0.4 }));
    });

    const note = ada.getByTestId("draw-compat-note");
    await expect(note).toBeVisible();
    await expect(note).toContainText("Ben is on an older version of Streamroom. Ask them to reload to draw together.");
    await ada.screenshot({ path: "test-results/draw-compat-note.png" });
    await note.getByRole("button", { name: "Dismiss version notice" }).click();
    await expect(note).toHaveCount(0);
  } finally {
    await adaCtx.close();
    await benCtx.close();
  }
});
