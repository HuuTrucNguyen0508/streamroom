// End-to-end: pinging a spot on a shared screen, and posting a snapshot of it to the chat.
// Reads the pixels of each page's draw canvas, so it checks what people actually see.

import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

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

async function share(page: Page): Promise<void> {
  await page.getByTestId("share").click();
  await page.getByTestId("preset-text").click();
}

/** Wait until the stage shows a picture with a size, so clicks land on it. */
async function picture(page: Page): Promise<void> {
  await expect.poll(() => page.locator(".stage-frame video").evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);
}

/** Click the middle of the picture on stage, the pen put down. */
async function ping(page: Page): Promise<void> {
  const box = (await page.locator(".stage-frame video").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function room(browser: Browser, baseURL: string, names: string[]): Promise<{ pages: Page[]; contexts: BrowserContext[] }> {
  const contexts = await Promise.all(names.map(() => browser.newContext()));
  await contexts[0]!.request.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL }, data: { passphrase } });
  const { id } = await (await contexts[0]!.request.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL } })).json();
  const pages: Page[] = [];
  for (const [i, name] of names.entries()) {
    const page = await contexts[i]!.newPage();
    page.on("pageerror", (e) => console.log(`[${name}] pageerror: ${e.message}`));
    await join(page, `/r/${id}`, name);
    pages.push(page);
  }
  return { pages, contexts };
}

test("a click on a friend's screen pings that spot for both of you, then fades", async ({ browser, baseURL }) => {
  const { pages: [ada, ben], contexts } = await room(browser, baseURL!, ["Ada", "Ben"]);
  try {
    await share(ada!);
    await picture(ben!);
    await expect(ben!.getByTestId("draw-layer")).toHaveCSS("pointer-events", "none");

    // A drag across the picture isn't a ping.
    const box = (await ben!.locator(".stage-frame video").boundingBox())!;
    await ben!.mouse.move(box.x + 100, box.y + 100);
    await ben!.mouse.down();
    await ben!.mouse.move(box.x + 160, box.y + 140, { steps: 5 });
    await ben!.mouse.up();
    // Nor is one that wanders off and comes back to where it began.
    await ben!.mouse.down();
    await ben!.mouse.move(box.x + 220, box.y + 180, { steps: 5 });
    await ben!.mouse.move(box.x + 160, box.y + 140, { steps: 5 });
    await ben!.mouse.up();
    await ben!.waitForTimeout(300);
    expect(await painted(ada!)).toBe(0);

    await ping(ben!);
    await expect.poll(() => painted(ada!), { message: "Ada sees Ben's ping on her preview" }).toBeGreaterThan(200);
    // Ada is watching the screen Ben pinged: her screen reader hears who did.
    await expect(ada!.getByTestId("ping-announcer")).toHaveText("Ben pinged this screen");
    await expect.poll(() => painted(ben!), { message: "Ben sees his own ping" }).toBeGreaterThan(200);
    await ada!.screenshot({ path: "test-results/ping-sharer.png" });
    // Pinging doesn't pick up the pen.
    await expect(ben!.getByTestId("draw-toggle")).toHaveAttribute("aria-pressed", "false");

    await expect.poll(() => painted(ada!), { message: "the ping fades on Ada", timeout: 6000 }).toBe(0);
    await expect.poll(() => painted(ben!), { message: "the ping fades on Ben", timeout: 6000 }).toBe(0);

    // A click on the caption is not a ping.
    await ben!.locator(".stage-caption > span").first().click();
    await ben!.waitForTimeout(300);
    expect(await painted(ada!)).toBe(0);
  } finally {
    for (const c of contexts) await c.close();
  }
});

test("a ping on a screen you aren't watching lights its tab and leaves your stage alone", async ({ browser, baseURL }) => {
  const { pages: [ada, ben], contexts } = await room(browser, baseURL!, ["Ada", "Ben"]);
  try {
    await share(ada!);
    await picture(ben!);
    await share(ben!);
    // Ben chooses Ada's screen; Ada chooses Ben's.
    await ben!.getByRole("tab", { name: "Ada's screen" }).click();
    await ada!.getByRole("tab", { name: "Ben's screen" }).click();
    await picture(ada!);
    await expect(ben!.getByRole("tab", { name: "Ada's screen" })).toHaveAttribute("aria-selected", "true");

    // Ada pings Ben's screen. Ben is watching hers, so his own tab lights up and a note says who.
    await ping(ada!);
    await expect(ben!.getByRole("tab", { name: /Your screen/ })).toHaveClass(/is-unseen/);
    await expect(ben!.locator(".toast")).toHaveText("Ada pinged your screen");
    await expect(ben!.getByRole("tab", { name: "Ada's screen" })).toHaveAttribute("aria-selected", "true");
    // Ada's stage stays on the screen she pinged.
    await expect(ada!.getByRole("tab", { name: "Ben's screen" })).toHaveAttribute("aria-selected", "true");
  } finally {
    for (const c of contexts) await c.close();
  }
});

test("a snapshot posts the screen and its marks to the chat as a picture", async ({ browser, baseURL }) => {
  const { pages: [ada, ben], contexts } = await room(browser, baseURL!, ["Ada", "Ben"]);
  try {
    await share(ada!);
    await picture(ben!);
    await ping(ben!);
    await ben!.getByTestId("snapshot").click();
    await expect(ben!.locator(".toast")).toHaveText("Snapshot posted to chat");

    await ada!.getByTestId("chat-toggle").click();
    const card = ada!.getByTestId("file-card");
    await expect(card).toHaveCount(1);
    await expect(card).toContainText(/Ada's screen \d\d-\d\d-\d\d\.png/);
    const img = ada!.locator('[data-testid="file-preview"] img');
    await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth), { message: "Ada's chat shows the snapshot" }).toBeGreaterThan(0);
    // The fake screen is all opaque greens; every mark color isn't. Ben's ring and name are in the
    // middle of the picture, and the screen itself fills a corner the ping doesn't reach.
    const { marked, screen } = await img.evaluate((el) => {
      const pic = el as HTMLImageElement;
      const c = document.createElement("canvas");
      c.width = pic.naturalWidth;
      c.height = pic.naturalHeight;
      const ctx = c.getContext("2d")!;
      ctx.drawImage(pic, 0, 0);
      const middle = ctx.getImageData(c.width * 0.4, c.height * 0.4, c.width * 0.2, c.height * 0.2).data;
      let marked = 0;
      for (let i = 0; i < middle.length; i += 4) if (middle[i]! > 150 || middle[i + 2]! > 150) marked++;
      const corner = ctx.getImageData(c.width * 0.2, c.height * 0.2, 40, 40).data;
      let screen = 0;
      for (let i = 0; i < corner.length; i += 4) if (corner[i + 3] === 255 && corner[i + 1]! > corner[i]! && corner[i + 1]! > corner[i + 2]!) screen++;
      return { marked, screen };
    });
    expect(marked, "the snapshot carries Ben's ping").toBeGreaterThan(30);
    expect(screen, "the snapshot carries the shared screen itself").toBe(1600);
  } finally {
    for (const c of contexts) await c.close();
  }
});
