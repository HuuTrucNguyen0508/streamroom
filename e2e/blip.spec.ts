// End-to-end: a friend's signaling connection drops and comes straight back. They keep their member
// id, so the file they posted still downloads, and a viewer who chose their screen keeps it on stage
// with no "started sharing" note.

import { chromium, expect, request, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";

const passphrase = process.env.E2E_HOST_PASSPHRASE ?? "streamroom-test-only";

async function friend(browser: Browser, name: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (err) => console.log(`[${name}] pageerror: ${err.message}`));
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
  remotes: Map<string, { info: { name: string }; link: { pc: RTCPeerConnection; polite: boolean } | null }>;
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

let host: Promise<APIRequestContext> | null = null;
/** A new room. The host signs in once per run: sign-ins are rate limited. */
async function newRoom(baseURL: string, seats?: number): Promise<string> {
  host ??= (async () => {
    const context = await request.newContext();
    await context.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL }, data: { passphrase } });
    return context;
  })();
  const res = await (await host).post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL }, ...(seats ? { data: { seats } } : {}) });
  return ((await res.json()) as { id: string }).id;
}

async function room(browser: Browser, baseURL: string, names: string[], mic = true): Promise<Page[]> {
  const pages = await Promise.all(names.map((n) => friend(browser, n)));
  const id = await newRoom(baseURL);
  for (const [i, n] of names.entries()) await join(pages[i]!, `${baseURL}/r/${id}`, n, mic);
  return pages;
}

/** Ada and Ben by role: the impolite side offers first and opens the channels. */
async function sides(ada: Page, ben: Page) {
  const adaPolite = await ada.evaluate(() => [...(window as unknown as Win).__streamroom.remotes.values()][0]!.link!.polite);
  const [polite, impolite] = adaPolite ? [ada, ben] : [ben, ada];
  return { polite, impolite, politeName: adaPolite ? "Ada" : "Ben", impoliteName: adaPolite ? "Ben" : "Ada" };
}

/**
 * Build a new link to `name` but leave the old connection open and unheard, as when its close never
 * reaches the friend: their end keeps the old connection, still looking alive, and only the new one's
 * certificate tells them it's gone.
 */
const rebuildUnseen = (page: Page, name: string) => page.evaluate((name) => {
  const call = (window as unknown as Win).__streamroom;
  const remote = [...call.remotes.values()].find((r) => r.info.name === name)!;
  const old = remote.link as unknown as { closed: boolean; close(): void };
  old.close = () => { old.closed = true; };
  call.replaceLink(remote);
}, name);

const signalingState = (page: Page, name: string) => page.evaluate((name) => {
  const call = (window as unknown as Win).__streamroom;
  return [...call.remotes.values()].find((r) => r.info.name === name)?.link?.pc.signalingState ?? "none";
}, name);

/** Both ends on new connections that carry the share, a ping on it, and a file. */
async function recovered(polite: Page, impolite: Page, politeName: string, impoliteName: string): Promise<void> {
  await expect.poll(async () => (await inbound(polite, impoliteName)).state, { timeout: 20_000 }).toBe("connected");
  await expect.poll(async () => (await inbound(impolite, politeName)).state, { timeout: 20_000 }).toBe("connected");
  expect(await samePc(polite, impoliteName)).toBe(false);
  expect(await samePc(impolite, politeName)).toBe(false);
  await grows(`${politeName} sees ${impoliteName}'s screen again`, async () => (await inbound(polite, impoliteName)).frames);
  // The new link's draw channel carries a ping.
  await expect(polite.locator(".stage-frame video")).toBeVisible();
  const box = (await polite.locator(".stage-frame video").boundingBox())!;
  await polite.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(impolite.getByTestId("ping-announcer")).toHaveText(`${politeName} pinged this screen`);
  // And its control channel a download.
  await impolite.getByTestId("chat-toggle").click();
  await impolite.getByTestId("chat-file-input").setInputFiles({ name: "after.bin", mimeType: "application/octet-stream", buffer: randomBytes(50_000) });
  await impolite.getByTestId("chat-send").click();
  await polite.getByTestId("chat-toggle").click();
  const card = polite.locator('[data-testid="file-card"][data-name="after.bin"]');
  await card.getByRole("button", { name: "Download" }).click();
  await expect(card.getByRole("button", { name: "Save" })).toBeVisible({ timeout: 20_000 });
}

test("a friend who blips keeps their id, their posted file and the viewer's chosen screen", async ({ browser, baseURL }) => {
  const ada = await friend(browser, "Ada"), ben = await friend(browser, "Ben"), cy = await friend(browser, "Cy"), dee = await friend(browser, "Dee");
  try {
    const id = await newRoom(baseURL!, 4);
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
    const id = await newRoom(baseURL!);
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
    const id = await newRoom(baseURL!);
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

test("a friend's new connection replaces a link whose close never arrived: the impolite side rebuilds", async ({ browser, baseURL }) => {
  const [ada, ben] = await room(browser, baseURL!, ["Ada", "Ben"], false);
  try {
    const { polite, impolite, politeName, impoliteName } = await sides(ada!, ben!);
    await share(impolite);
    await expect.poll(async () => (await inbound(polite, impoliteName)).frames).toBeGreaterThan(0);
    for (const p of [ada!, ben!]) await keepPcs(p);

    // The new link offers at once; the polite side, with no mic, sees a new certificate and starts over.
    await rebuildUnseen(impolite, politeName);
    await recovered(polite, impolite, politeName, impoliteName);
  } finally {
    for (const p of [ada!, ben!]) await p.context().close();
  }
});

test("a friend's new connection replaces a link whose close never arrived: the polite side rebuilds, and answers an offer sent again", async ({ browser, baseURL }) => {
  const [ada, ben] = await room(browser, baseURL!, ["Ada", "Ben"], false);
  try {
    const { polite, impolite, politeName, impoliteName } = await sides(ada!, ben!);
    for (const p of [ada!, ben!]) await keepPcs(p);

    // The impolite side goes off the room; meanwhile the polite side, with no mic and so nothing to
    // offer, builds a new link, and the impolite side starts a share whose offer can't go out.
    await hold(impolite);
    await expect(seatOf(polite, impoliteName)).toContainText("Reconnecting");
    await rebuildUnseen(polite, impoliteName);
    await share(impolite);
    await expect.poll(() => signalingState(impolite, politeName)).toBe("have-local-offer");
    expect(await samePc(impolite, politeName)).toBe(true);

    // Back on the room, the offer goes again. The polite side's new link answers it with its own
    // certificate, so the impolite side drops that answer and starts over too.
    await release(impolite);
    await expect(impolite.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible({ timeout: 15_000 });
    await recovered(polite, impolite, politeName, impoliteName);
  } finally {
    for (const p of [ada!, ben!]) await p.context().close();
  }
});

test("a link that never connected is built again when the friend is back, even with no mic on either side", async ({ browser, baseURL }) => {
  const ada = await friend(browser, "Ada"), ben = await friend(browser, "Ben");
  try {
    // Each side's first connection never hands out an ICE candidate, so it negotiates but never connects.
    for (const p of [ada, ben]) await p.addInitScript(() => {
      const Real = RTCPeerConnection;
      let first = true;
      window.RTCPeerConnection = class extends Real {
        constructor(config?: RTCConfiguration) {
          super(config);
          if (first) Object.defineProperty(this, "onicecandidate", { set() {}, get: () => null });
          first = false;
        }
      };
    });
    const id = await newRoom(baseURL!);
    await join(ada, `${baseURL}/r/${id}`, "Ada", false);
    await join(ben, `${baseURL}/r/${id}`, "Ben", false);
    const { polite, impolite, politeName, impoliteName } = await sides(ada, ben);
    await expect.poll(() => signalingState(impolite, politeName)).toBe("stable");
    for (const p of [ada, ben]) await keepPcs(p);
    await impolite.waitForTimeout(1_000);
    expect((await inbound(impolite, politeName)).state).not.toBe("connected");

    // The impolite side blips. The polite side lets go of the dead link and builds a new one that
    // waits for an offer; the impolite side, back, mustn't keep its own dead one.
    await blip(impolite);
    await expect(impolite.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => (await inbound(impolite, politeName)).state, { timeout: 20_000 }).toBe("connected");
    await expect.poll(async () => (await inbound(polite, impoliteName)).state, { timeout: 20_000 }).toBe("connected");
    expect(await samePc(impolite, politeName)).toBe(false);
    expect(await samePc(polite, impoliteName)).toBe(false);
  } finally {
    for (const p of [ada, ben]) await p.context().close();
  }
});

/** Record every tone this page's call decides to play. */
const recordCues = (page: Page) => page.evaluate(() => {
  const w = window as unknown as { __streamroom: { cue(c: string): void }; __cues: string[] };
  const call = w.__streamroom;
  const play = call.cue.bind(call);
  w.__cues = [];
  call.cue = (c) => { w.__cues.push(c); play(c); };
});
const cuesOn = (page: Page) => page.evaluate(() => (window as unknown as { __cues: string[] }).__cues);
const seatNames = (page: Page) => page.evaluate(() => (window as unknown as { __streamroom: { view: { members: { name: string }[] } } }).__streamroom.view.members.map((m) => m.name).sort());

/** A friend's page died and they came back as someone new: one seat, no tones, and the recorder works. */
async function cameBackAsNew(browser: Browser, ada: Page, newBen: Page, url: string, quietMs: number): Promise<void> {
  await join(newBen, url, "Ben");
  const newId = await selfId(newBen);
  await expect.poll(() => memberIds(ada), { timeout: 15_000 }).toEqual([`Ben:${newId}`]);
  await expect.poll(async () => (await inbound(ada, "Ben")).state).toBe("connected");
  await ada.waitForTimeout(quietMs);
  expect(await seatNames(ada)).toEqual(["Ben"]);
  expect(await cuesOn(ada)).toEqual([]);
  // Someone really new still gets a tone.
  const cy = await friend(browser, "Cy");
  try {
    await join(cy, url, "Cy");
    await expect.poll(() => cuesOn(ada)).toEqual(["join"]);
  } finally {
    await cy.context().close();
  }
}

test("a friend whose page died and who reloads with its token has one seat, and no tones", async ({ browser, baseURL }) => {
  const [ada, ben] = await room(browser, baseURL!, ["Ada", "Ben"]);
  const newBen = await friend(browser, "Ben (reloaded)");
  try {
    const url = ada!.url();
    const roomId = new URL(url).pathname.split("/").at(-1)!;
    const token = await ben!.evaluate((id) => sessionStorage.getItem(`streamroom:resume:${id}`), roomId);
    expect(token).not.toBeNull();
    await recordCues(ada!);
    // Ben's page goes off the room, and its connection to Ada stays open: nothing tells Ada it died.
    await ben!.evaluate(() => {
      const call = (window as unknown as Win).__streamroom;
      for (const r of call.remotes.values()) {
        const link = r.link as unknown as { closed: boolean; close(): void };
        link.close = () => { link.closed = true; };
      }
    });
    await hold(ben!);
    await expect(seatOf(ada!, "Ben")).toContainText("Reconnecting");
    expect((await inbound(ada!, "Ben")).state).toBe("connected");
    // The reloaded page carries Ben's token, without asking to keep his id: the server says the old one is gone.
    await newBen.addInitScript(([key, value]) => sessionStorage.setItem(key, value), [`streamroom:resume:${roomId}`, token!] as const);
    await cameBackAsNew(browser, ada!, newBen, url, 4_000);
  } finally {
    for (const p of [ada!, ben!, newBen]) await p.context().close();
  }
});

test("a friend whose browser froze and who comes back from a fresh one has one seat, and no tones", async ({ browser, baseURL }, testInfo) => {
  // Ben's browser is its own process, so it can stop answering without closing anything.
  const server = await chromium.launchServer({ ...testInfo.project.use.launchOptions, headless: true });
  const group = -server.process().pid!;
  const ada = await friend(browser, "Ada"), newBen = await friend(browser, "Ben (new browser)");
  try {
    const ben = await (await (await chromium.connect(server.wsEndpoint())).newContext()).newPage();
    const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
    await join(ada, url, "Ada");
    await join(ben, url, "Ben");
    await expect.poll(async () => (await inbound(ada, "Ben")).state).toBe("connected");
    await recordCues(ada);
    // His socket drops, then the whole browser goes silent: the link to Ada still looks connected.
    await hold(ben);
    await expect(seatOf(ada, "Ben")).toContainText("Reconnecting");
    process.kill(group, "SIGSTOP");
    expect((await inbound(ada, "Ben")).state).toBe("connected");
    // A fresh browser has no token. Stay past the 35 s away grace and the leave tone's delay: no late tone either.
    await cameBackAsNew(browser, ada, newBen, url, 38_000);
  } finally {
    process.kill(group, "SIGKILL");
    for (const p of [ada, newBen]) await p.context().close();
  }
});

test("a friend's link that goes disconnected while they're off the room recovers on the same connection when they're back", async ({ browser, baseURL }, testInfo) => {
  // Ben's browser is its own process, so it can go silent without closing anything.
  const server = await chromium.launchServer({ ...testInfo.project.use.launchOptions, headless: true });
  const group = -server.process().pid!;
  const ada = await friend(browser, "Ada");
  try {
    const ben = await (await (await chromium.connect(server.wsEndpoint())).newContext()).newPage();
    const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
    await join(ada, url, "Ada");
    await join(ben, url, "Ben");
    await grows("Ada hears Ben", async () => (await inbound(ada, "Ben")).packets);
    await grows("Ben hears Ada", async () => (await inbound(ben, "Ada")).packets);
    for (const p of [ada, ben]) {
      await keepPcs(p);
      await recordCues(p);
    }

    // Ben goes off the room, then his whole browser stops answering for a while.
    await hold(ben);
    await expect(seatOf(ada, "Ben")).toContainText("Reconnecting");
    const frozenAt = Date.now();
    process.kill(group, "SIGSTOP");
    await expect.poll(async () => (await inbound(ada, "Ben")).state, { timeout: 15_000 }).toBe("disconnected");
    await ada.waitForTimeout(Math.max(0, 10_000 - (Date.now() - frozenAt)));
    process.kill(group, "SIGCONT");

    // He's back under his id: the same connection on both ends carries sound again, with no tones.
    await release(ben);
    await expect(ben.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => (await inbound(ada, "Ben")).state, { timeout: 20_000 }).toBe("connected");
    await expect.poll(async () => (await inbound(ben, "Ada")).state, { timeout: 20_000 }).toBe("connected");
    await expect(seatOf(ada, "Ben")).not.toContainText("Reconnecting");
    expect(await samePc(ada, "Ben")).toBe(true);
    expect(await samePc(ben, "Ada")).toBe(true);
    await grows("Ada hears Ben again", async () => (await inbound(ada, "Ben")).packets);
    await grows("Ben hears Ada again", async () => (await inbound(ben, "Ada")).packets);
    // An ICE restart offered while Ben was away never reached him: it was sent again, so the link
    // isn't stuck mid-negotiation, and a share started now still reaches Ada over it.
    await expect.poll(() => signalingState(ada, "Ben")).toBe("stable");
    await expect.poll(() => signalingState(ben, "Ada")).toBe("stable");
    await share(ben);
    await expect.poll(async () => (await inbound(ada, "Ben")).frames, { message: "Ada decodes Ben's new share" }).toBeGreaterThan(0);
    expect(await samePc(ada, "Ben")).toBe(true);
    expect(await samePc(ben, "Ada")).toBe(true);
    await ada.waitForTimeout(4_000);
    expect(await cuesOn(ada)).toEqual([]);
    expect(await cuesOn(ben)).toEqual([]);
  } finally {
    process.kill(group, "SIGKILL");
    await ada.context().close();
  }
});
