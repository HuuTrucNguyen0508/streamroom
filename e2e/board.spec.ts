// End-to-end: two friends share the board. Checklist edits, ticks, moves and removals reach the other
// side; both type in the notes at once and end up with the same text; an edit made while one of them
// is cut off from the room arrives when they're back; the export matches; and a room that emptied
// starts with an empty board.

import { expect, request, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";

const passphrase = process.env.E2E_HOST_PASSPHRASE ?? "streamroom-test-only";

type Win = { __streamroom: { sig: { ws: WebSocket | null; connect(): void } }; __retry: boolean };

async function friend(browser: Browser, name: string): Promise<Page> {
  const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  page.on("pageerror", (err) => console.log(`[${name}] pageerror: ${err.message}`));
  return page;
}

async function join(page: Page, url: string, name: string): Promise<void> {
  await page.goto(url);
  await page.getByLabel("Your name").fill(name);
  const button = page.getByRole("button", { name: "Join without mic", exact: true });
  await expect(button).toBeEnabled();
  await button.click();
  await expect(page.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible();
}

let host: Promise<APIRequestContext> | null = null;
/** A new room. The host signs in once per run: sign-ins are rate limited. */
async function newRoom(baseURL: string): Promise<string> {
  host ??= (async () => {
    const context = await request.newContext();
    await context.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL }, data: { passphrase } });
    return context;
  })();
  const res = await (await host).post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL } });
  return ((await res.json()) as { id: string }).id;
}

/** Drop signaling and keep it down until `release`. */
const hold = (page: Page) => page.evaluate(() => {
  const w = window as unknown as Win;
  w.__retry = false;
  w.__streamroom.sig.connect = () => { w.__retry = true; };
  w.__streamroom.sig.ws?.close();
});
const release = (page: Page) => page.evaluate(() => {
  const w = window as unknown as Win;
  delete (w.__streamroom.sig as Partial<Win["__streamroom"]["sig"]>).connect;
  if (w.__retry) w.__streamroom.sig.connect();
});

const items = (page: Page) => page.getByTestId("board-item-text");
/** The row whose text is `text` right now. Rows move, so find it again after a reorder. */
async function item(page: Page, text: string) {
  await expect(items(page).first()).toBeVisible();
  const index = await items(page).evaluateAll((els, text) => els.findIndex((el) => (el as HTMLInputElement).value === text), text);
  if (index === -1) throw new Error(`no item "${text}"`);
  return page.getByTestId("board-item").nth(index);
}
const values = (page: Page) => items(page).evaluateAll((els) => els.map((el) => (el as HTMLInputElement).value));
const notes = (page: Page) => page.getByTestId("board-notes");

async function add(page: Page, text: string): Promise<void> {
  await page.getByTestId("board-add").fill(text);
  await page.getByTestId("board-add").press("Enter");
  await expect(page.getByTestId("board-add")).toHaveValue("");
}

/** Types into the notes with the caret at `at` ("start" or "end"), a key at a time, like a person. */
async function typeNotes(page: Page, at: "start" | "end", text: string): Promise<void> {
  await notes(page).evaluate((el: HTMLTextAreaElement, at) => {
    el.focus();
    const i = at === "start" ? 0 : el.value.length;
    el.setSelectionRange(i, i);
  }, at);
  await page.keyboard.type(text, { delay: 25 });
}

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

test("friends share a live checklist and notes, and an emptied room starts a new board", async ({ browser, baseURL }) => {
  const id = await newRoom(baseURL!);
  const url = `${baseURL}/r/${id}`;
  const ada = await friend(browser, "Ada");
  const ben = await friend(browser, "Ben");
  await join(ada, url, "Ada");
  await join(ben, url, "Ben");
  for (const page of [ada, ben]) {
    await page.getByTestId("board-toggle").click();
    await expect(page.getByTestId("board-panel")).toBeVisible();
  }
  // Opening the board on a desktop puts you in the add field.
  await expect(ada.getByTestId("board-add")).toBeFocused();

  await add(ada, "Book the table");
  await add(ada, "Bring snacks");
  await add(ada, "Pick a game");
  await expect.poll(() => values(ben)).toEqual(["Book the table", "Bring snacks", "Pick a game"]);

  // Ben ticks one: Ada sees it ticked, and by whom.
  await (await item(ben, "Book the table")).getByRole("checkbox").check();
  await expect((await item(ada, "Book the table")).getByRole("checkbox")).toBeChecked();
  await expect((await item(ada, "Book the table")).getByTestId("board-ticked-by")).toHaveText("Ticked by Ben");
  await expect(ada.getByTestId("board-tally")).toHaveText("1 of 3 done");

  // Ada edits an item in place.
  await (await item(ada, "Bring snacks")).getByTestId("board-item-text").fill("Bring crisps");
  await expect.poll(() => values(ben)).toEqual(["Book the table", "Bring crisps", "Pick a game"]);

  // Ben moves one up with its button, keeping focus on that button; Ada moves one with the keyboard.
  const up = (await item(ben, "Pick a game")).getByRole("button", { name: "Move “Pick a game” up" });
  await up.click();
  await expect.poll(() => values(ada)).toEqual(["Book the table", "Pick a game", "Bring crisps"]);
  await expect((await item(ben, "Pick a game")).getByRole("button", { name: "Move “Pick a game” up" })).toBeFocused();
  await (await item(ada, "Book the table")).getByTestId("board-item-text").press("Alt+ArrowDown");
  await expect.poll(() => values(ben)).toEqual(["Pick a game", "Book the table", "Bring crisps"]);
  await expect((await item(ada, "Book the table")).getByTestId("board-item-text")).toBeFocused();

  // Ada removes one.
  await (await item(ada, "Bring crisps")).getByRole("button", { name: "Remove “Bring crisps”" }).click();
  await expect.poll(() => values(ben)).toEqual(["Pick a game", "Book the table"]);

  // Both type in the notes at the same moment, at opposite ends.
  await notes(ada).fill("Meet at eight.");
  await expect(notes(ben)).toHaveValue("Meet at eight.");
  await Promise.all([typeNotes(ada, "start", "Ada here. "), typeNotes(ben, "end", " Ben too.")]);
  await expect(notes(ada)).toHaveValue("Ada here. Meet at eight. Ben too.");
  await expect(notes(ben)).toHaveValue("Ada here. Meet at eight. Ben too.");

  // A friend's change while the board is closed lights the toggle; opening it puts the light out.
  await ben.getByTestId("board-panel").getByRole("button", { name: "Close board" }).click();
  await expect(ben.getByTestId("board-toggle")).toBeFocused();
  await add(ada, "Bring cards");
  await expect(ben.getByTestId("board-dot")).toBeVisible();
  await expect(ben.getByTestId("board-toggle")).toHaveAccessibleName("Board, changed since you last looked");
  await ben.getByTestId("board-toggle").click();
  await expect(ben.getByTestId("board-dot")).toHaveCount(0);

  // Ben is cut off from the room and edits anyway. Ada sees it once Ben is back.
  await hold(ben);
  await expect(ben.locator('[data-screen="call"][data-phase="reconnecting"]')).toBeVisible();
  await add(ben, "Added while offline");
  await typeNotes(ben, "end", " Offline note.");
  await ada.waitForTimeout(1500);
  await expect.poll(() => values(ada)).toEqual(["Pick a game", "Book the table", "Bring cards"]);
  await release(ben);
  await expect(ben.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible();
  await expect.poll(() => values(ada)).toEqual(["Pick a game", "Book the table", "Bring cards", "Added while offline"]);
  await expect(notes(ada)).toHaveValue("Ada here. Meet at eight. Ben too. Offline note.");

  // The export: copied and downloaded, the same Markdown.
  const expected = [
    `# Streamroom board, ${today()}`,
    "",
    "- [ ] Pick a game",
    "- [x] Book the table (ticked by Ben)",
    "- [ ] Bring cards",
    "- [ ] Added while offline",
    "",
    "## Notes",
    "",
    "Ada here. Meet at eight. Ben too. Offline note.",
    "",
  ].join("\n");
  await ada.getByTestId("board-copy").click();
  await expect(ada.getByTestId("board-panel").locator("footer").getByText("Copied the board as Markdown.")).toBeVisible();
  expect(await ada.evaluate(() => navigator.clipboard.readText())).toBe(expected);
  const [download] = await Promise.all([ada.waitForEvent("download"), ada.getByTestId("board-download").click()]);
  expect(download.suggestedFilename()).toBe(`streamroom-board-${today()}.md`);
  expect(await readFile((await download.path())!, "utf8")).toBe(expected);

  // Everyone leaves. Whoever comes back to the invite finds a new, empty board.
  await ada.getByTestId("leave").click();
  await ben.getByTestId("leave").click();
  await expect(ben.locator('[data-screen="call"]')).toHaveCount(0);
  const back = await friend(browser, "Ada again");
  await join(back, url, "Ada");
  await back.getByTestId("board-toggle").click();
  await expect(back.getByTestId("board-item")).toHaveCount(0);
  await expect(notes(back)).toHaveValue("");
  await expect(back.getByText("Add things to do together.")).toBeVisible();
});

test("the mobile Board traps keyboard focus and returns it on close", async ({ browser, baseURL }) => {
  const page = await friend(browser, "Ada");
  await page.setViewportSize({ width: 390, height: 844 });
  await join(page, `${baseURL}/r/${await newRoom(baseURL!)}`, "Ada");
  const toggle = page.getByTestId("board-toggle");
  await toggle.click();
  const dialog = page.getByRole("dialog", { name: "Board" });
  const close = dialog.getByRole("button", { name: "Close board" });
  const download = dialog.getByTestId("board-download");
  await expect(dialog.getByTestId("board-add")).toBeFocused();
  await download.focus();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(download).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(toggle).toBeFocused();
});

test("the mobile Board shows pending work and explains a refused notes edit", async ({ browser, baseURL }) => {
  const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
  const ada = await friend(browser, "Ada");
  const ben = await friend(browser, "Ben");
  await ben.setViewportSize({ width: 390, height: 844 });
  await join(ada, url, "Ada");
  await join(ben, url, "Ben");
  for (const page of [ada, ben]) await page.getByTestId("board-toggle").click();

  const seed = "x".repeat(19_000);
  const full = `${seed}${"a".repeat(1000)}`;
  await notes(ada).fill(seed);
  await expect(notes(ben)).toHaveValue(seed);
  await hold(ben);
  await expect(ben.locator('[data-screen="call"][data-phase="reconnecting"]')).toBeVisible();
  await notes(ben).fill(`${seed}${"b".repeat(1000)}`);
  const panel = ben.getByTestId("board-panel");
  const pending = panel.getByText("Board changes are waiting to sync.");
  await expect(pending).toBeVisible();
  await notes(ada).fill(full);
  await expect(notes(ada)).toHaveValue(full);
  // A fresh tab only sees the accepted state, so Ben's reconnect runs against a full board.
  const observer = await friend(browser, "Observer");
  await join(observer, url, "Observer");
  await expect(observer.getByTestId("board-dot")).toHaveCount(0);
  await observer.getByTestId("board-toggle").click();
  await expect(notes(observer)).toHaveValue(full);
  await release(ben);
  await expect(panel.getByText("Couldn't share your notes edit. Notes hold up to 20,000 characters.")).toBeVisible();
  await expect(pending).toHaveCount(0);
  await expect(notes(ben)).toHaveValue(full);
  await notes(ben).fill("Shared again");
  await expect(notes(ada)).toHaveValue("Shared again");
  await expect(notes(observer)).toHaveValue("Shared again");
});

test("refused offline pastes leave the shared notes intact and keep both drafts", async ({ browser, baseURL }) => {
  const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
  const ada = await friend(browser, "Ada");
  const ben = await friend(browser, "Ben");
  await join(ada, url, "Ada");
  await join(ben, url, "Ben");
  for (const page of [ada, ben]) await page.getByTestId("board-toggle").click();

  const original = "A".repeat(20_000);
  const authoritative = `${original.slice(0, -1)}B`;
  const paste = "漢".repeat(20_000);
  await notes(ben).fill(original);
  await expect(notes(ada)).toHaveValue(original);
  await hold(ada);
  await expect(ada.locator('[data-screen="call"][data-phase="reconnecting"]')).toBeVisible();
  await notes(ada).fill(paste);
  await expect(notes(ada)).toHaveValue(paste);
  await notes(ben).fill(authoritative);

  const observer = await friend(browser, "Observer");
  await join(observer, url, "Observer");
  await observer.getByTestId("board-toggle").click();
  await expect(notes(observer)).toHaveValue(authoritative);
  await release(ada);

  const panel = ada.getByTestId("board-panel");
  await expect(panel.getByText("Couldn't share your notes edit. Notes hold up to 20,000 characters.")).toBeVisible();
  for (const page of [ada, ben, observer]) {
    await expect.poll(() => notes(page).evaluate((el: HTMLTextAreaElement, expected) => ({
      intact: el.value === expected, length: el.value.length,
    }), authoritative)).toEqual({ intact: true, length: 20_000 });
  }
  await ada.getByText("Unshared notes draft").click();
  await expect(ada.getByRole("textbox", { name: "Unshared notes draft" })).toHaveValue(paste);

  const secondPaste = "字".repeat(20_000);
  const secondShared = `${original.slice(0, -1)}C`;
  await hold(ada);
  await expect(ada.locator('[data-screen="call"][data-phase="reconnecting"]')).toBeVisible();
  await notes(ada).fill(secondPaste);
  await notes(ben).fill(secondShared);
  await expect(notes(observer)).toHaveValue(secondShared);
  await release(ada);
  await expect(notes(ada)).toHaveValue(secondShared);

  const drafts = panel.locator("details").filter({ hasText: "Unshared notes draft" });
  await expect(drafts).toHaveCount(2);
  await drafts.nth(1).locator("summary").click();
  await expect(drafts.nth(0).getByRole("textbox")).toHaveValue(paste);
  await expect(drafts.nth(1).getByRole("textbox")).toHaveValue(secondPaste);
  await drafts.nth(0).getByRole("button", { name: "Dismiss draft" }).click();
  await expect(drafts).toHaveCount(1);
  await expect(drafts.getByRole("textbox")).toHaveValue(secondPaste);
});

test("focus follows the surviving rows when a peer removes the focused item", async ({ browser, baseURL }) => {
  const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
  const ada = await friend(browser, "Ada");
  const ben = await friend(browser, "Ben");
  await join(ada, url, "Ada");
  await join(ben, url, "Ben");
  for (const page of [ada, ben]) await page.getByTestId("board-toggle").click();
  for (const text of ["First", "Middle", "Last"]) await add(ada, text);
  await expect.poll(() => values(ben)).toEqual(["First", "Middle", "Last"]);

  await (await item(ada, "Middle")).getByTestId("board-item-text").focus();
  for (const [remove, focus] of [["Middle", "Last"], ["Last", "First"]] as const) {
    await (await item(ben, remove)).getByRole("button", { name: `Remove “${remove}”` }).click();
    await expect(ada.getByRole("checkbox", { name: `Done: ${focus}`, exact: true })).toBeFocused();
  }
  await (await item(ben, "First")).getByRole("button", { name: "Remove “First”" }).click();
  await expect(ada.getByTestId("board-add")).toBeFocused();
});

test("IME composition waits until compositionend and preserves remote notes edits", async ({ browser, baseURL }) => {
  const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
  const ada = await friend(browser, "Ada");
  const ben = await friend(browser, "Ben");
  await join(ada, url, "Ada");
  await join(ben, url, "Ben");
  for (const page of [ada, ben]) await page.getByTestId("board-toggle").click();

  await notes(ada).fill("hello world");
  await expect(notes(ben)).toHaveValue("hello world");

  // Count board messages Ada sends while composing.
  await ada.evaluate(() => {
    const w = window as unknown as { __streamroom: { sig: { send(m: { t: string }): void } }; __boardSent: number };
    w.__boardSent = 0;
    const orig = w.__streamroom.sig.send.bind(w.__streamroom.sig);
    w.__streamroom.sig.send = (m: { t: string }) => {
      if (m.t === "board") w.__boardSent++;
      return orig(m);
    };
  });

  // Start composing at index 5 ("hello| world"), emit update + input mid-composition.
  await notes(ada).evaluate((el: HTMLTextAreaElement) => {
    el.focus();
    el.setSelectionRange(5, 5);
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    el.value = "helloni world";
    el.setSelectionRange(7, 7);
    el.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "ni" }));
    el.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true, inputType: "insertCompositionText", data: "ni" }));
  });

  // Wait past the 100 ms flush window: nothing should be sent yet.
  await ada.waitForTimeout(250);
  expect(await ada.evaluate(() => (window as unknown as { __boardSent: number }).__boardSent)).toBe(0);
  await expect(notes(ben)).toHaveValue("hello world");

  // Remote edit arrives mid-composition: Ada's DOM value must not be clobbered.
  await notes(ben).fill("! hello world");
  await expect.poll(() => ada.evaluate(() => (window as unknown as { __streamroom: { board: { content: { notes: string } } } }).__streamroom.board.content.notes)).toBe("! hello world");
  await expect(notes(ada)).toHaveValue("helloni world");
  expect(await ada.evaluate(() => (window as unknown as { __boardSent: number }).__boardSent)).toBe(0);

  // Commit composition: both tabs get the merged text, and Ada's caret maps past Ben's prefix.
  const caret = await notes(ada).evaluate((el: HTMLTextAreaElement) => {
    el.value = "hello你 world";
    el.setSelectionRange(6, 6);
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你" }));
    return [el.selectionStart, el.selectionEnd];
  });
  expect(caret).toEqual([8, 8]);
  await expect(notes(ada)).toHaveValue("! hello你 world");
  await expect(notes(ben)).toHaveValue("! hello你 world");

  // Item text input: composition ignores mid-composition input and keyCode 229 Enter.
  await add(ada, "Task");
  await expect.poll(() => values(ben)).toEqual(["Task"]);
  const itemInput = (await item(ada, "Task")).getByTestId("board-item-text");
  await itemInput.evaluate((el: HTMLInputElement) => {
    el.focus();
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    el.value = "Taskni";
    el.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "ni" }));
    el.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true, inputType: "insertCompositionText", data: "ni" }));
    const kd = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", isComposing: true });
    Object.defineProperty(kd, "keyCode", { value: 229 });
    el.dispatchEvent(kd);
  });
  await ada.waitForTimeout(250);
  await expect(itemInput).toBeFocused();
  await expect.poll(() => values(ben)).toEqual(["Task"]);
  await itemInput.evaluate((el: HTMLInputElement) => {
    el.value = "Task你";
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你" }));
  });
  await expect.poll(() => values(ben)).toEqual(["Task你"]);

  // Add field: keyCode 229 Enter during composition does not submit half-finished text.
  const addInput = ada.getByTestId("board-add");
  await addInput.evaluate((el: HTMLInputElement) => {
    el.focus();
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    el.value = "kaimono";
    el.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true, inputType: "insertCompositionText", data: "kaimono" }));
    const kd = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", isComposing: true });
    Object.defineProperty(kd, "keyCode", { value: 229 });
    el.dispatchEvent(kd);
  });
  await ada.waitForTimeout(250);
  await expect.poll(() => values(ada)).toEqual(["Task你"]);
  await addInput.evaluate((el: HTMLInputElement) => {
    el.value = "買い物";
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "買い物" }));
  });
  await addInput.press("Enter");
  await expect.poll(() => values(ben)).toEqual(["Task你", "買い物"]);
});

test("IME on a checklist item keeps a remote rename on cancel and merges on commit", async ({ browser, baseURL }) => {
  const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
  const ada = await friend(browser, "Ada");
  const ben = await friend(browser, "Ben");
  await join(ada, url, "Ada");
  await join(ben, url, "Ben");
  for (const page of [ada, ben]) await page.getByTestId("board-toggle").click();

  await add(ada, "Task");
  await expect.poll(() => values(ben)).toEqual(["Task"]);

  const cdp = await ada.context().newCDPSession(ada);

  // 1. Cancel composition during a remote rename: Ben's rename survives on both tabs.
  const firstInput = (await item(ada, "Task")).getByTestId("board-item-text");
  await firstInput.evaluate((el: HTMLInputElement) => { el.focus(); el.setSelectionRange(el.value.length, el.value.length); });
  await cdp.send("Input.imeSetComposition", { text: "ni", selectionStart: 2, selectionEnd: 2 });
  await expect(firstInput).toHaveValue("Taskni");

  await (await item(ben, "Task")).getByTestId("board-item-text").fill("Book table");
  await expect.poll(() => ada.evaluate(() => (window as unknown as { __streamroom: { board: { content: { items: { text: string }[] } } } }).__streamroom.board.content.items[0]?.text)).toBe("Book table");
  // Composition stays undisturbed in Ada's DOM until she finishes.
  await expect(firstInput).toHaveValue("Taskni");

  // Cancel IME composition (empty commit).
  await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
  await ada.waitForTimeout(250);
  await expect.poll(() => values(ada)).toEqual(["Book table"]);
  await expect.poll(() => values(ben)).toEqual(["Book table"]);

  // 2. Commit composition during a non-overlapping remote rename: local splice merges onto the renamed text.
  await firstInput.evaluate((el: HTMLInputElement) => { el.focus(); el.setSelectionRange(el.value.length, el.value.length); });
  await cdp.send("Input.imeSetComposition", { text: "ni", selectionStart: 2, selectionEnd: 2 });
  await expect(firstInput).toHaveValue("Book tableni");

  await (await item(ben, "Book table")).getByTestId("board-item-text").fill("Friday: Book table");
  await expect.poll(() => ada.evaluate(() => (window as unknown as { __streamroom: { board: { content: { items: { text: string }[] } } } }).__streamroom.board.content.items[0]?.text)).toBe("Friday: Book table");

  await cdp.send("Input.insertText", { text: "你" });
  await expect.poll(() => values(ada)).toEqual(["Friday: Book table你"]);
  await expect.poll(() => values(ben)).toEqual(["Friday: Book table你"]);

  // 3. Commit composition during a full remote replacement (ambiguous): keeps the remote rename.
  await firstInput.evaluate((el: HTMLInputElement) => { el.focus(); el.setSelectionRange(el.value.length, el.value.length); });
  await cdp.send("Input.imeSetComposition", { text: "ha", selectionStart: 2, selectionEnd: 2 });
  await (await item(ben, "Friday: Book table你")).getByTestId("board-item-text").fill("Call the venue");
  await expect.poll(() => ada.evaluate(() => (window as unknown as { __streamroom: { board: { content: { items: { text: string }[] } } } }).__streamroom.board.content.items[0]?.text)).toBe("Call the venue");

  await cdp.send("Input.insertText", { text: "好" });
  await ada.waitForTimeout(250);
  await expect.poll(() => values(ada)).toEqual(["Call the venue"]);
  await expect.poll(() => values(ben)).toEqual(["Call the venue"]);
  // Ada's composed item text is preserved as a copyable draft rather than silently dropped.
  await expect(ada.getByRole("textbox", { name: "Unshared checklist draft" })).toHaveValue("Friday: Book table你好");
  await ada.getByRole("button", { name: "Dismiss draft" }).click();
  await expect(ada.getByRole("textbox", { name: "Unshared checklist draft" })).toHaveCount(0);
});

test("notes IME commit over a selection preserves a peer's insert inside it and keeps a draft", async ({ browser, baseURL }) => {
  const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
  const ada = await friend(browser, "Ada");
  const ben = await friend(browser, "Ben");
  await join(ada, url, "Ada");
  await join(ben, url, "Ben");
  for (const page of [ada, ben]) await page.getByTestId("board-toggle").click();

  await notes(ada).fill("abcd");
  await expect(notes(ben)).toHaveValue("abcd");

  // Ada selects "bc" in "abcd" and starts composing.
  await notes(ada).evaluate((el: HTMLTextAreaElement) => {
    el.focus();
    el.setSelectionRange(1, 3);
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    el.value = "ago d";
    el.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "go" }));
    el.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true, inputType: "insertCompositionText", data: "go" }));
  });

  // Ben inserts "X" between "b" and "c" while Ada is composing.
  await notes(ben).fill("abXcd");
  await expect.poll(() => ada.evaluate(() => (window as unknown as { __streamroom: { board: { content: { notes: string } } } }).__streamroom.board.content.notes)).toBe("abXcd");

  // Ada commits "語": shared notes stay "abXcd" (X is never erased) and Ada gets her composed text as a draft.
  await notes(ada).evaluate((el: HTMLTextAreaElement) => {
    el.value = "a語d";
    el.setSelectionRange(2, 2);
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "語" }));
  });
  await expect(notes(ada)).toHaveValue("abXcd");
  await expect(notes(ben)).toHaveValue("abXcd");
  await ada.getByText("Unshared notes draft", { exact: true }).click();
  await expect(ada.getByRole("textbox", { name: "Unshared notes draft" })).toHaveValue("a語d");
});

test("real IME commit of a repeated character merges past a non-overlapping peer delete", async ({ browser, baseURL }) => {
  const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
  const ada = await friend(browser, "Ada");
  const ben = await friend(browser, "Ben");
  await join(ada, url, "Ada");
  await join(ben, url, "Ben");
  for (const page of [ada, ben]) await page.getByTestId("board-toggle").click();

  await notes(ada).fill("x語語y");
  await expect(notes(ben)).toHaveValue("x語語y");

  const cdp = await ada.context().newCDPSession(ada);
  // Place caret at index 1 ("x|語語y") and compose with real CDP IME.
  await notes(ada).evaluate((el: HTMLTextAreaElement) => {
    el.focus();
    el.setSelectionRange(1, 1);
  });
  await cdp.send("Input.imeSetComposition", { text: "go", selectionStart: 2, selectionEnd: 2 });
  await expect(notes(ada)).toHaveValue("xgo語語y");

  // Ben deletes [2,4) ("語y" -> "x語") while Ada is composing at index 1.
  await notes(ben).fill("x語");
  await expect.poll(() => ada.evaluate(() => (window as unknown as { __streamroom: { board: { content: { notes: string } } } }).__streamroom.board.content.notes)).toBe("x語");

  // Ada commits "語": merges cleanly at index 1 ("x語語") with no needless draft.
  await cdp.send("Input.insertText", { text: "語" });
  await expect(notes(ada)).toHaveValue("x語語");
  await expect(notes(ben)).toHaveValue("x語語");
  await expect(ada.getByRole("textbox", { name: "Unshared notes draft" })).toHaveCount(0);
});

test("removing a checklist item mid-IME saves a draft and keeps the commit out of Add an item", async ({ browser, baseURL }) => {
  const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
  const ada = await friend(browser, "Ada");
  const ben = await friend(browser, "Ben");
  await join(ada, url, "Ada");
  await join(ben, url, "Ben");
  for (const page of [ada, ben]) await page.getByTestId("board-toggle").click();

  await add(ada, "Task");
  await expect.poll(() => values(ben)).toEqual(["Task"]);

  const cdp = await ada.context().newCDPSession(ada);
  const taskInput = (await item(ada, "Task")).getByTestId("board-item-text");
  await taskInput.evaluate((el: HTMLInputElement) => {
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  });
  await cdp.send("Input.imeSetComposition", { text: "ni", selectionStart: 2, selectionEnd: 2 });
  await expect(taskInput).toHaveValue("Taskni");

  // Ben removes the item while Ada is mid-composition.
  await (await item(ben, "Task")).getByRole("button", { name: "Remove “Task”" }).click();
  await expect(ada.getByTestId("board-item")).toHaveCount(0);

  // Ada's draft is captured on unmount, and a subsequent IME commit does not spill into "Add an item".
  await expect(ada.getByRole("textbox", { name: "Unshared checklist draft" })).toHaveValue("Taskni");
  await cdp.send("Input.insertText", { text: "你" });
  await expect(ada.getByTestId("board-add")).toHaveValue("");
});

test("Leave and reload warn when Board has queued edits or unshared drafts", async ({ browser, baseURL }) => {
  const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
  const ada = await friend(browser, "Ada");
  const ben = await friend(browser, "Ben");
  await join(ada, url, "Ada");
  await join(ben, url, "Ben");
  for (const page of [ada, ben]) await page.getByTestId("board-toggle").click();

  const unloadGuarded = (page: Page) => page.evaluate(() => {
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  });

  // No unsent work: beforeunload is not prevented.
  expect(await unloadGuarded(ben)).toBe(false);

  // Offline edit queues work: beforeunload and Leave both guard against losing it.
  await hold(ben);
  await expect(ben.locator('[data-screen="call"][data-phase="reconnecting"]')).toBeVisible();
  await add(ben, "Offline task");
  await expect.poll(() => unloadGuarded(ben)).toBe(true);
  await ben.getByTestId("leave").click();
  await expect(ben.getByTestId("leave-confirm")).toBeVisible();
  await expect(ben.getByTestId("leave-confirm")).toContainText("haven't synced yet");
  await ben.getByTestId("leave-stay").click();
  await expect(ben.getByTestId("leave-confirm")).toHaveCount(0);

  // Once synced, the guard clears automatically.
  await release(ben);
  await expect.poll(() => values(ada)).toEqual(["Offline task"]);
  await expect.poll(() => unloadGuarded(ben)).toBe(false);

  // An unshared notes draft also guards Leave and reload until dismissed.
  const seed = "A".repeat(20_000);
  const authoritative = `${seed.slice(0, -1)}B`;
  const paste = "漢".repeat(20_000);
  await notes(ben).fill(seed);
  await expect(notes(ada)).toHaveValue(seed);
  await hold(ada);
  await expect(ada.locator('[data-screen="call"][data-phase="reconnecting"]')).toBeVisible();
  await notes(ada).fill(paste);
  await notes(ben).fill(authoritative);
  // Wait for Ben's edit to be acknowledged by the server before Ada reconnects.
  await expect.poll(() => unloadGuarded(ben)).toBe(false);
  await release(ada);
  await expect(ada.getByText("Unshared notes draft")).toBeVisible();
  await expect.poll(() => unloadGuarded(ada)).toBe(true);
  await ada.getByTestId("leave").click();
  await expect(ada.getByTestId("leave-confirm")).toBeVisible();
  await expect(ada.getByTestId("leave-confirm")).toContainText("unshared notes draft");
  await ada.getByTestId("leave-stay").click();

  // Dismissing the draft clears the guard so Leave exits directly.
  await ada.getByText("Unshared notes draft").click();
  await ada.getByRole("button", { name: "Dismiss draft" }).click();
  await expect.poll(() => unloadGuarded(ada)).toBe(false);
  await ada.getByTestId("leave").click();
  await expect(ada.locator('[data-screen="call"]')).toHaveCount(0);
});

test("board screenshots", async ({ browser, baseURL }) => {
  const dir = process.env.BOARD_SHOTS;
  test.skip(!dir, "Set BOARD_SHOTS to a folder to take screenshots of the board.");
  const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
  const ada = await friend(browser, "Ada");
  const ben = await friend(browser, "Ben");
  await join(ada, url, "Ada");
  await join(ben, url, "Ben");
  await ada.getByTestId("board-toggle").click();
  for (const t of ["Book the table for Friday", "Bring snacks", "Pick the first game", "Set up the projector cable"]) await add(ada, t);
  await (await item(ada, "Book the table for Friday")).getByRole("checkbox").check();
  await ben.getByTestId("board-toggle").click();
  await (await item(ben, "Bring snacks")).getByRole("checkbox").check();
  await notes(ada).fill("Meet at eight at Ben's.\nScores so far: Ada 3, Ben 2.\nhttps://example.com/rules");
  await expect(notes(ben)).toHaveValue(/Scores so far/);
  await ada.setViewportSize({ width: 1280, height: 760 });
  await (await item(ada, "Pick the first game")).hover();
  await ada.screenshot({ path: `${dir}/board-desktop.png` });
  await ben.getByTestId("board-panel").getByRole("button", { name: "Close board" }).click();
  await add(ada, "Charge the controllers");
  await ben.setViewportSize({ width: 1280, height: 760 });
  await expect(ben.getByTestId("board-dot")).toBeVisible();
  await ben.screenshot({ path: `${dir}/board-dot-desktop.png` });
  await ada.setViewportSize({ width: 390, height: 844 });
  await ada.screenshot({ path: `${dir}/board-phone.png` });
  await ada.getByTestId("board-add").fill("x".repeat(10));
  await notes(ada).focus();
  await ada.screenshot({ path: `${dir}/board-phone-notes.png` });
});
