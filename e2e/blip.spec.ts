// End-to-end: a friend's signaling connection drops and comes straight back. They keep their member
// id, so the file they posted still downloads, and a viewer who chose their screen keeps it on stage
// with no "started sharing" note.

import { expect, test, type Browser, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";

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

async function share(page: Page): Promise<void> {
  await page.getByTestId("share").click();
  await page.getByTestId("preset-text").click();
  await expect(page.getByTestId("stop-share")).toBeVisible();
}

const selfId = (page: Page) => page.evaluate(() => (window as unknown as { __streamroom: { view: { selfId: string | null } } }).__streamroom.view.selfId);
const memberIds = (page: Page) => page.evaluate(() => (window as unknown as { __streamroom: { view: { members: { id: string; name: string }[] } } }).__streamroom.view.members.map((m) => `${m.name}:${m.id}`).sort());
/** Drop this tab's signaling socket the way a network blip would. */
const blip = (page: Page) => page.evaluate(() => (window as unknown as { __streamroom: { sig: { ws: WebSocket | null } } }).__streamroom.sig.ws?.close());

type Internals = {
  remotes: Map<string, { info: { name: string }; link: { pc: RTCPeerConnection } | null }>;
  sig: { ws: WebSocket | null; connect(): void };
  replaceLink(remote: unknown): void;
};
type Win = { __streamroom: Internals; __pcs: Map<string, RTCPeerConnection | undefined>; __retry: boolean };

/** Remember this page's RTCPeerConnection to each friend, by name. */
const keepPcs = (page: Page) => page.evaluate(() => {
  const w = window as unknown as Win;
  w.__pcs = new Map([...w.__streamroom.remotes.values()].map((r) => [r.info.name, r.link?.pc]));
});
/** The page still talks to `name` over the RTCPeerConnection it had at keepPcs. */
const samePc = (page: Page, name: string) => page.evaluate((name) => {
  const w = window as unknown as Win;
  const pc = [...w.__streamroom.remotes.values()].find((r) => r.info.name === name)?.link?.pc;
  return pc !== undefined && pc === w.__pcs.get(name);
}, name);
/** Audio packets received and video frames decoded from `name` on this page, and the link's state. */
const inbound = (page: Page, name: string) => page.evaluate(async (name) => {
  const w = window as unknown as Win;
  const pc = [...w.__streamroom.remotes.values()].find((r) => r.info.name === name)?.link?.pc;
  let packets = 0, frames = 0;
  (await pc?.getStats())?.forEach((s: { type: string; kind?: string; packetsReceived?: number; framesDecoded?: number }) => {
    if (s.type !== "inbound-rtp") return;
    if (s.kind === "audio") packets += s.packetsReceived ?? 0;
    else frames += s.framesDecoded ?? 0;
  });
  return { packets, frames, state: pc?.connectionState ?? "none" };
}, name);
/** Drop signaling and keep it down until `release`. */
const hold = (page: Page) => page.evaluate(() => {
  const w = window as unknown as Win;
  w.__retry = false;
  w.__streamroom.sig.connect = () => { w.__retry = true; };
  w.__streamroom.sig.ws?.close();
});
const release = (page: Page) => page.evaluate(() => {
  const w = window as unknown as Win;
  delete (w.__streamroom.sig as Partial<Internals["sig"]>).connect;
  // The retry already came and went while held: make it now. Otherwise its timer still will.
  if (w.__retry) w.__streamroom.sig.connect();
});
const seatOf = (page: Page, name: string) => page.getByTestId("seat").filter({ hasText: name });
/** Wait until `read` gives a bigger number than it does now. */
async function grows(label: string, read: () => Promise<number>, timeout = 8_000): Promise<void> {
  const start = await read();
  await expect.poll(read, { message: label, timeout, intervals: [250] }).toBeGreaterThan(start);
}

async function room(browser: Browser, baseURL: string, names: string[]): Promise<Page[]> {
  const pages = await Promise.all(names.map((n) => friend(browser, n)));
  const host = pages[0]!.context().request;
  await host.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL }, data: { passphrase } });
  const { id } = (await (await host.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL } })).json()) as { id: string };
  for (const [i, n] of names.entries()) await join(pages[i]!, `${baseURL}/r/${id}`, n);
  return pages;
}

test("a friend who blips keeps their id, their posted file and the viewer's chosen screen", async ({ browser, baseURL }) => {
  const ada = await friend(browser, "Ada"), ben = await friend(browser, "Ben"), cy = await friend(browser, "Cy"), dee = await friend(browser, "Dee");
  try {
    const host = ada.context().request;
    await host.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL! }, data: { passphrase } });
    const { id } = (await (await host.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL! }, data: { seats: 4 } })).json()) as { id: string };
    for (const [p, n] of [[ada, "Ada"], [ben, "Ben"], [cy, "Cy"], [dee, "Dee"]] as const) await join(p, `${baseURL}/r/${id}`, n);

    // Ada and Cy share; Ben chooses Cy's screen. Ada posts a file.
    await share(ada);
    await share(cy);
    await ben.getByRole("tab", { name: /Cy's screen/ }).click();
    await expect(ben.getByTestId("stage")).toContainText("Cy is sharing");
    // Dee never picks a screen, so she watches the newest share: Cy's.
    await expect(dee.getByTestId("stage")).toContainText("Cy is sharing");
    await ada.getByTestId("chat-toggle").click();
    await ada.getByTestId("chat-file-input").setInputFiles({ name: "notes.bin", mimeType: "application/octet-stream", buffer: randomBytes(50_000) });
    await ada.getByTestId("chat-send").click();
    const card = ben.locator('[data-testid="file-card"][data-name="notes.bin"]');
    await ben.getByTestId("chat-toggle").click();
    await expect(card).toBeVisible();

    const adaId = await selfId(ada);
    const roster = await memberIds(ben);

    // Ada's connection blips.
    await blip(ada);
    await expect(ada.locator('[data-screen="call"][data-phase="reconnecting"]')).toBeVisible();
    await expect(ada.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible({ timeout: 15_000 });
    expect(await selfId(ada)).toBe(adaId);
    await expect.poll(() => memberIds(ben)).toEqual(roster);

    // Ada's share comes back as the same share: Ben keeps Cy's screen, with no "started sharing"
    // note and no lit tab for Ada.
    await expect(ben.getByRole("tab", { name: /Ada's screen/ })).toBeVisible({ timeout: 15_000 });
    await ben.waitForTimeout(500);
    await expect(ben.getByTestId("stage")).toContainText("Cy is sharing");
    await expect(ben.locator(".toast")).toHaveCount(0);
    await expect(ben.getByRole("tab", { name: /Ada's screen/ })).not.toHaveClass(/is-unseen/);
    // Ada's older share coming back doesn't take Dee's stage either.
    await expect(dee.getByRole("tab", { name: /Ada's screen/ })).toBeVisible();
    await expect(dee.getByTestId("stage")).toContainText("Cy is sharing");

    // Her file card still works: Ben downloads it from her.
    await card.getByRole("button", { name: "Download" }).click();
    await expect(card.getByRole("button", { name: "Save" })).toBeVisible({ timeout: 20_000 });

    // Cy's only friend's share is Ada's, so it's on his stage; when it blips, it comes back there.
    await expect(cy.getByTestId("stage")).toContainText("Ada is sharing");
    await blip(ada);
    await expect(ada.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible({ timeout: 15_000 });
    await expect(cy.getByTestId("stage")).toContainText("Ada is sharing", { timeout: 15_000 });

    // Ben's own blip keeps his id too.
    const benId = await selfId(ben);
    await blip(ben);
    await expect(ben.locator('[data-screen="call"][data-phase="reconnecting"]')).toBeVisible();
    await expect(ben.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible({ timeout: 15_000 });
    expect(await selfId(ben)).toBe(benId);
  } finally {
    for (const p of [ada, ben, cy, dee]) await p.context().close();
  }
});

test("TURN credentials refresh before they expire, and live links take the new ones", async ({ browser, baseURL }) => {
  const ada = await friend(browser, "Ada"), ben = await friend(browser, "Ben");
  try {
    // Short-lived credentials, a new username each time they're fetched.
    let fetched = 0;
    await ada.route("**/api/ice**", (route) => {
      fetched++;
      return route.fulfill({ json: { iceServers: [{ urls: ["stun:127.0.0.1:3478"] }, { urls: ["turn:127.0.0.1:3478"], username: `user${fetched}`, credential: "secret" }], ttlSeconds: 15 } });
    });
    const host = ada.context().request;
    await host.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL! }, data: { passphrase } });
    const { id } = (await (await host.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL! } })).json()) as { id: string };
    await join(ada, `${baseURL}/r/${id}`, "Ada");
    await join(ben, `${baseURL}/r/${id}`, "Ben");
    const username = () => ada.evaluate(() => {
      const call = (window as unknown as { __streamroom: { remotes: Map<string, { link: { pc: RTCPeerConnection } | null }> } }).__streamroom;
      const servers = [...call.remotes.values()][0]?.link?.pc.getConfiguration().iceServers ?? [];
      return servers.find((s) => s.username)?.username ?? null;
    });
    await expect.poll(username).toBe("user1");
    // Refetched at three quarters of 15 s, and handed to the live link.
    await expect.poll(username, { timeout: 20_000 }).toBe("user2");
    expect(fetched).toBe(2);
  } finally {
    for (const p of [ada, ben]) await p.context().close();
  }
});

test("a download running when the sender's connection blips picks up again and finishes", async ({ browser, baseURL }, testInfo) => {
  const ada = await friend(browser, "Ada"), ben = await friend(browser, "Ben");
  try {
    const host = ada.context().request;
    await host.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL! }, data: { passphrase } });
    const { id } = (await (await host.post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL! } })).json()) as { id: string };
    await join(ada, `${baseURL}/r/${id}`, "Ada");
    await join(ben, `${baseURL}/r/${id}`, "Ben");
    await ada.getByTestId("chat-toggle").click();
    const path = testInfo.outputPath("film.bin");
    await writeFile(path, randomBytes(96 * 1024 * 1024));
    await ada.getByTestId("chat-file-input").setInputFiles(path);
    await ada.getByTestId("chat-send").click();
    await ben.getByTestId("chat-toggle").click();
    const card = ben.locator('[data-testid="file-card"][data-name="film.bin"]');
    await card.getByRole("button", { name: "Download" }).click();
    await expect(card).toHaveAttribute("data-state", "receiving");
    // Every phase the download goes through on Ben's side.
    await ben.evaluate(() => {
      const w = window as unknown as { __streamroom: { subscribe(fn: (v: { transfers: { incoming: Map<string, { phase: string }> } }) => void): void }; __phases: Set<string> };
      w.__phases = new Set();
      w.__streamroom.subscribe((v) => { for (const t of v.transfers.incoming.values()) w.__phases.add(t.phase); });
    });
    // Ada's signaling stays down while bytes keep arriving, so the download can't just finish first.
    await hold(ada);
    await expect(ada.locator('[data-screen="call"][data-phase="reconnecting"]')).toBeVisible();
    const received = () => ben.evaluate(() => {
      const w = window as unknown as { __streamroom: { view: { transfers: { incoming: Map<string, { received?: number }> } } } };
      return [...w.__streamroom.view.transfers.incoming.values()][0]?.received ?? -1;
    });
    await grows("Ben's download keeps going while Ada is off the room", received);
    await release(ada);
    await expect(ada.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible({ timeout: 15_000 });
    await expect(card).toHaveAttribute("data-state", "done", { timeout: 60_000 });
    // The link carried on through the blip, so the download never paused to start again.
    expect(await ben.evaluate(() => [...(window as unknown as { __phases: Set<string> }).__phases])).not.toContain("paused");
  } finally {
    for (const p of [ada, ben]) await p.context().close();
  }
});

test("a blip keeps the call itself running: sound, picture, marks and the same connection", async ({ browser, baseURL }) => {
  const [ada, ben] = await room(browser, baseURL!, ["Ada", "Ben"]);
  try {
    await share(ada!);
    await expect.poll(() => ben!.locator(".stage-frame video").evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);
    await grows("Ben hears Ada", async () => (await inbound(ben!, "Ada")).packets);
    for (const p of [ada!, ben!]) await keepPcs(p);

    // Ada's signaling goes down and stays down a while.
    await hold(ada!);
    await expect(ada!.locator('[data-screen="call"][data-phase="reconnecting"]')).toBeVisible();
    await expect(seatOf(ben!, "Ada")).toContainText("Reconnecting");
    await grows("Ben still hears Ada while she's off the room", async () => (await inbound(ben!, "Ada")).packets);
    await grows("Ben still sees Ada's screen while she's off the room", async () => (await inbound(ben!, "Ada")).frames);
    await expect(ada!.locator('[data-screen="call"][data-phase="reconnecting"]')).toBeVisible();

    await release(ada!);
    await expect(ada!.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible({ timeout: 15_000 });
    await expect(seatOf(ben!, "Ada")).not.toContainText("Reconnecting");
    expect(await samePc(ada!, "Ben")).toBe(true);
    expect(await samePc(ben!, "Ada")).toBe(true);

    // A ping on Ada's screen crosses the kept link.
    const box = (await ben!.locator(".stage-frame video").boundingBox())!;
    await ben!.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(ada!.getByTestId("ping-announcer")).toHaveText("Ben pinged this screen");

    // A share started after the rejoin negotiates over the same link and reaches Ada.
    await share(ben!);
    await expect.poll(async () => (await inbound(ada!, "Ben")).frames, { message: "Ada decodes Ben's new share" }).toBeGreaterThan(0);
    expect(await samePc(ada!, "Ben")).toBe(true);
    expect(await samePc(ben!, "Ada")).toBe(true);
  } finally {
    for (const p of [ada!, ben!]) await p.context().close();
  }
});

test("a link rebuilt during a blip recovers, and the other friends' links stay as they were", async ({ browser, baseURL }) => {
  const [ada, ben, cy] = await room(browser, baseURL!, ["Ada", "Ben", "Cy"]);
  try {
    await grows("Ben hears Ada", async () => (await inbound(ben!, "Ada")).packets);
    await grows("Cy hears Ada", async () => (await inbound(cy!, "Ada")).packets);
    for (const p of [ada!, ben!, cy!]) await keepPcs(p);

    await hold(ada!);
    await expect(seatOf(ben!, "Ada")).toContainText("Reconnecting");
    // While offline, Ada's side gives up its link to Ben and builds a new one.
    await ada!.evaluate(() => {
      const call = (window as unknown as Win).__streamroom;
      call.replaceLink([...call.remotes.values()].find((r) => r.info.name === "Ben"));
    });
    await release(ada!);
    await expect(ada!.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible({ timeout: 15_000 });

    // Ada and Ben are on new connections, and hear each other again.
    await expect.poll(async () => (await inbound(ada!, "Ben")).state, { timeout: 20_000 }).toBe("connected");
    await expect.poll(async () => (await inbound(ben!, "Ada")).state, { timeout: 20_000 }).toBe("connected");
    expect(await samePc(ada!, "Ben")).toBe(false);
    expect(await samePc(ben!, "Ada")).toBe(false);
    await grows("Ben hears Ada again", async () => (await inbound(ben!, "Ada")).packets);
    await grows("Ada hears Ben again", async () => (await inbound(ada!, "Ben")).packets);
    await expect(seatOf(ben!, "Ada")).not.toContainText("Reconnecting");

    // Cy's links never changed.
    expect(await samePc(ada!, "Cy")).toBe(true);
    expect(await samePc(cy!, "Ada")).toBe(true);
    expect(await samePc(ben!, "Cy")).toBe(true);
    await grows("Cy still hears Ada", async () => (await inbound(cy!, "Ada")).packets);
  } finally {
    for (const p of [ada!, ben!, cy!]) await p.context().close();
  }
});
