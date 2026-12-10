// End-to-end: the sharer turns on "Show marks on my desktop", and their tab links their share's ink to
// Streamroom Glass on this computer: a snapshot of the ink so far, then live changes, and the app's own
// pen strokes coming back as the sharer's ink. A small WebSocket server speaking protocol v2 stands in
// for the app (glass/ has its own tests, and its real overlay can't run in CI), so this checks the
// browser side: what the tab sends, when, and what everyone sees.

import { expect, test, type Page } from "@playwright/test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws") as typeof import("ws");

const passphrase = process.env.E2E_HOST_PASSPHRASE ?? "streamroom-test-only";
const GLASS_PORT = 47291;

test.use({ actionTimeout: 15_000 });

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

type Frame = Record<string, unknown> & { t: string };

/**
 * A stand-in for Streamroom Glass v2. It records what the tab sends, says it draws on "TEST-1" once a
 * generation is synced (never before), and can send pen strokes and pen state like the real app.
 */
function fakeGlass(origin: string) {
  const frames: Frame[] = [];
  const origins: string[] = [];
  let closes = 0;
  let socket: import("ws").WebSocket | null = null;
  let gen = 0;
  const server = new WebSocketServer({ host: "127.0.0.1", port: GLASS_PORT });
  server.on("connection", (ws, req) => {
    origins.push(req.headers.origin ?? "");
    if (req.headers.origin !== origin) return ws.close(1008);
    socket = ws;
    ws.send(JSON.stringify({ t: "hello", app: "streamroom-glass", v: 2 }));
    ws.on("message", (data) => {
      const msg = JSON.parse(String(data)) as Frame;
      frames.push(msg);
      if (msg.t === "share") gen = msg.gen as number;
      if (msg.t === "synced" && msg.gen === gen) ws.send(JSON.stringify({ t: "status", gen, output: "TEST-1" }));
      if (msg.t === "pen" && typeof msg.on === "boolean") ws.send(JSON.stringify({ t: "pen", gen, on: msg.on }));
    });
    ws.on("close", () => closes++);
  });
  const send = (msg: object) => socket!.send(JSON.stringify({ gen, ...msg }));
  const close = () =>
    new Promise((resolve) => {
      for (const client of server.clients) client.terminate();
      server.close(resolve);
    });
  return { frames, origins, gen: () => gen, send, closes: () => closes, close };
}

/** Pick up the pen and hover until `watcher` sees our pointer, so the pen's handlers are live. */
async function penUp(page: Page, watcher: Page): Promise<void> {
  await page.getByTestId("draw-toggle").click();
  await expect(page.getByTestId("draw-layer")).toHaveCSS("pointer-events", "auto");
  await expect(page.getByTestId("pen-reconnecting")).toHaveCount(0);
  const box = (await page.getByTestId("draw-layer").boundingBox())!;
  let dx = 0;
  await expect
    .poll(async () => {
      dx = (dx + 7) % 40;
      await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 4);
      return painted(watcher);
    })
    .toBeGreaterThan(50);
}

/** Drag a wave across the stage, `row` (0–1) of the way down. */
async function scribble(page: Page, row: number): Promise<void> {
  const box = (await page.getByTestId("draw-layer").boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height * row;
  await page.mouse.move(cx - 90, cy);
  await page.mouse.down();
  for (let i = 0; i <= 20; i++) await page.mouse.move(cx - 90 + i * 9, cy + (i % 2) * 20);
  await page.mouse.up();
}

test("the sharer's tab links their share's ink with Streamroom Glass, both ways", async ({ browser, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const adaCtx = await browser.newContext();
  const benCtx = await browser.newContext();
  let glass: ReturnType<typeof fakeGlass> | null = null;
  try {
    await adaCtx.request.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL! }, data: { passphrase } });
    const { id } = await (await adaCtx.request.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL! } })).json();
    const ada = await adaCtx.newPage();
    const ben = await benCtx.newPage();
    for (const [p, n] of [[ada, "Ada"], [ben, "Ben"]] as const) p.on("pageerror", (e) => console.log(`[${n}] pageerror: ${e.message}`));
    await join(ada, `/r/${id}`, "Ada");
    await join(ben, `/r/${id}`, "Ben");

    await ada.getByTestId("share").click();
    await ada.locator('[data-testid^="preset-"]').first().click();
    const toggle = ada.getByTestId("glass-toggle");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    // Only the sharer gets the switch.
    await expect(ben.getByTestId("draw-toggle")).toBeVisible();
    await expect(ben.getByTestId("glass-toggle")).toHaveCount(0);
    await expect.poll(() => ben.locator(".stage-frame video").evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);

    // Ben draws before the app is running: it reaches the app later, in the snapshot.
    await penUp(ben, ada);
    await scribble(ben, 0.4);
    await ben.mouse.move(5, 5);
    await expect.poll(() => painted(ada), { message: "Ada has Ben's stroke" }).toBeGreaterThan(1000);

    // Turned on with no app running: say so, with the command to start it.
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(toggle).toHaveAttribute("data-state", "attention");
    const note = ada.getByTestId("glass-note");
    await expect(note).toContainText("Streamroom couldn't reach Streamroom Glass");
    await expect(note.locator("code")).toHaveText(`streamroom-glass --origin ${origin}`);
    // No desktop pen to offer yet.
    await expect(ada.getByTestId("glass-pen")).toHaveCount(0);
    await ada.screenshot({ path: "test-results/glass-missing.png" });

    // The app starts; coming back to the tab connects at once.
    glass = fakeGlass(origin);
    await ada.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(toggle).toHaveAttribute("data-state", "drawing");
    await expect(note).toHaveCount(0);
    await ada.mouse.move(5, 5);
    // Lit like the pressed pen: tungsten, not the attention color.
    await expect(toggle).toHaveCSS("color", "rgb(244, 184, 96)");
    expect(glass.origins).toEqual([origin]);
    const share = glass.frames[0]!;
    expect(share).toMatchObject({ t: "share", gen: 1 });
    expect(share.color).toMatch(/^#[0-9a-f]{6}$/);
    // The fake capture is a 16:9 monitor.
    expect((share.w as number) / (share.h as number)).toBeCloseTo(16 / 9, 2);

    // The snapshot: Ben's stroke as points, ended, then synced, all on this generation.
    const synced = glass.frames.findIndex((f) => f.t === "synced");
    expect(glass.frames[synced]).toEqual({ t: "synced", gen: 1 });
    const snapshot = glass.frames.slice(1, synced) as (Frame & { m: { t: string; n?: number; p?: number[] } })[];
    expect(snapshot.map((f) => [f.t, f.name, f.gen, f.m.t])).toEqual([
      ["mark", "Ben", 1, "pts"],
      ["mark", "Ben", 1, "up"],
    ]);
    expect(snapshot[0]!.m.n).toBe(1);
    expect(snapshot[0]!.m.p!.length).toBeGreaterThan(10);
    await ada.screenshot({ path: "test-results/glass-drawing.png" });

    // Live: Ben draws again, and each change reaches the app as it happens.
    await scribble(ben, 0.6);
    await ben.mouse.move(5, 5);
    await expect.poll(() => glass!.frames.slice(synced).some((f) => f.t === "mark" && (f.m as { t: string }).t === "leave")).toBe(true);
    const live = glass.frames.slice(synced + 1).filter((f) => f.t === "mark");
    expect(new Set(live.map((m) => m.name))).toEqual(new Set(["Ben"]));
    expect(new Set(live.map((m) => m.gen))).toEqual(new Set([1]));
    expect(live.map((m) => (m.m as { t: string }).t)).toEqual(expect.arrayContaining(["move", "down", "line", "up", "leave"]));

    // Ada asks for the pen on her desktop; the app takes it out, and pressing again puts it away.
    const pen = ada.getByTestId("glass-pen");
    await expect(pen).toHaveAttribute("aria-pressed", "false");
    await pen.click();
    await expect.poll(() => glass!.frames.at(-1)).toEqual({ t: "pen", gen: 1, on: true });
    await expect(pen).toHaveAttribute("aria-pressed", "true");
    await pen.click();
    await expect.poll(() => glass!.frames.at(-1)).toEqual({ t: "pen", gen: 1, on: false });
    await expect(pen).toHaveAttribute("aria-pressed", "false");
    await pen.click();
    await expect.poll(() => glass!.frames.at(-1)).toEqual({ t: "pen", gen: 1, on: true });
    await expect(pen).toHaveAttribute("aria-pressed", "true");

    // She draws on her desktop: it's her ink, so Ben sees it, and the app hears it back as Ada's.
    const before = await painted(ben);
    glass.send({ t: "ink", g: 1, m: { t: "down", x: 0.2, y: 0.8 } });
    for (let i = 1; i <= 30; i++) glass.send({ t: "ink", g: 1, m: { t: "line", x: 0.2 + i * 0.015, y: 0.8 - (i % 2) * 0.02 } });
    glass.send({ t: "ink", g: 1, m: { t: "up" } });
    await expect.poll(() => glass!.frames.find((f) => f.t === "inkEnd")).toEqual({ t: "inkEnd", gen: 1, g: 1 });
    await expect.poll(() => painted(ben), { message: "Ben sees Ada's desktop stroke" }).toBeGreaterThan(before + 1000);
    const echoed = glass.frames.filter((f) => f.t === "mark" && f.name === "Ada").map((f) => (f.m as { t: string }).t);
    expect(echoed[0]).toBe("down");
    expect(echoed.at(-1)).toBe("up");
    // Undo from the desktop takes it back for everyone.
    glass.send({ t: "ink", m: { t: "undo" } });
    await expect.poll(() => painted(ben), { message: "Ada's desktop undo reaches Ben" }).toBeLessThan(before + 200);

    // Clear all ink, from the tab, reaches the app as a wipe.
    await ada.getByTestId("draw-wipe").click();
    await expect.poll(() => glass!.frames.at(-1)).toEqual({ t: "wipe", gen: 1 });
    await expect.poll(() => painted(ben), { message: "Ben sees it all cleared" }).toBe(0);

    // Stopping the share tells the app, then lets it go.
    await ada.getByTestId("stop-share").click();
    await expect.poll(() => glass!.frames.at(-1)).toEqual({ t: "stop", gen: 1 });
    await expect.poll(() => glass!.closes()).toBe(1);
    // The switch remembers being on for the next share.
    await ada.reload();
    await join(ada, `/r/${id}`, "Ada");
    await ada.getByTestId("share").click();
    await ada.locator('[data-testid^="preset-"]').first().click();
    await expect(ada.getByTestId("glass-toggle")).toHaveAttribute("data-state", "drawing");
  } finally {
    await glass?.close();
    await adaCtx.close();
    await benCtx.close();
  }
});
