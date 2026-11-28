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
    await blip(ada);
    await expect(ada.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible({ timeout: 15_000 });
    await expect(card).toHaveAttribute("data-state", "done", { timeout: 60_000 });
  } finally {
    for (const p of [ada, ben]) await p.context().close();
  }
});
