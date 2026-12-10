// End-to-end: three friends vote on the board. A new vote lights the board's dot for a friend who
// has it closed; votes show up live with names; one friend changes their vote with the keyboard;
// a vote cast while cut off from the room counts once they're back; the starter closes the vote,
// which moves a friend's focus off the radios it took away; and the export lists the result.

import { expect, request, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";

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
async function newRoom(baseURL: string): Promise<string> {
  host ??= (async () => {
    const context = await request.newContext();
    await context.post(`${baseURL}/api/host-session`, { headers: { Origin: baseURL }, data: { passphrase } });
    return context;
  })();
  const res = await (await host).post(`${baseURL}/api/rooms`, { headers: { Origin: baseURL } });
  return ((await res.json()) as { id: string }).id;
}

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

const vote = (page: Page, question: string) => page.getByTestId("vote").filter({ has: page.getByTestId("vote-question-text").getByText(question, { exact: true }) });
/** Each option of a vote as "text count voters", in order. */
const results = (page: Page, question: string) => vote(page, question).getByTestId("vote-option-row").evaluateAll((rows) => rows.map((row) => [
  row.querySelector(".vote-text")?.textContent,
  row.querySelector("[data-testid=vote-count]")?.textContent,
  row.querySelector("[data-testid=vote-names]")?.textContent ?? "",
].join(" ").trim()));

async function startVote(page: Page, question: string, options: string[]): Promise<void> {
  await page.getByTestId("vote-new").click();
  await page.getByTestId("vote-question").fill(question);
  for (let i = 2; i < options.length; i++) {
    await page.getByTestId("vote-add-option").click();
    // "Add option" focuses the new field a frame later. Wait for it: fill() focuses and then types in
    // two steps, and that late focus landing in between would type an option into the wrong field.
    await expect(page.getByTestId("vote-option").nth(i)).toBeFocused();
  }
  for (const [i, text] of options.entries()) await page.getByTestId("vote-option").nth(i).fill(text);
  await page.getByTestId("vote-option").last().press("Enter");
  await expect(vote(page, question)).toBeVisible();
}

test("friends vote live, one changes their mind, and the starter closes the vote", async ({ browser, baseURL }) => {
  const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
  const ada = await friend(browser, "Ada");
  const ben = await friend(browser, "Ben");
  const cy = await friend(browser, "Cy");
  await join(ada, url, "Ada");
  await join(ben, url, "Ben");
  await join(cy, url, "Cy");
  for (const page of [ada, ben]) await page.getByTestId("board-toggle").click();

  // Ben asks; Cy has the board closed, so its dot lights up.
  await startVote(ben, "Pizza or tacos?", ["Pizza", "Tacos", "Sushi"]);
  await expect(vote(ben, "Pizza or tacos?").getByRole("radio", { name: "Pizza" })).toBeFocused();
  await expect(cy.getByTestId("board-dot")).toBeVisible();
  await cy.getByTestId("board-toggle").click();
  await expect(cy.getByTestId("board-dot")).toHaveCount(0);
  await expect(vote(cy, "Pizza or tacos?").getByTestId("vote-status")).toHaveText("Asked by Ben. No votes yet.");
  // Only the starter (and the host, Ada) may close it.
  await expect(vote(cy, "Pizza or tacos?").getByTestId("vote-close")).toHaveCount(0);
  await expect(vote(cy, "Pizza or tacos?").getByTestId("vote-remove")).toHaveCount(0);
  await expect(vote(ada, "Pizza or tacos?").getByTestId("vote-close")).toBeVisible();

  // Ada and Cy vote at about the same time; everyone sees both, with names.
  await vote(ada, "Pizza or tacos?").getByRole("radio", { name: "Tacos" }).check();
  await vote(cy, "Pizza or tacos?").getByRole("radio", { name: "Pizza" }).check();
  for (const page of [ada, ben, cy]) {
    await expect.poll(() => results(page, "Pizza or tacos?")).toEqual(["Pizza 1 Cy", "Tacos 1 Ada", "Sushi 0"]);
  }
  await expect(vote(ben, "Pizza or tacos?").getByTestId("vote-status")).toHaveText("Asked by Ben. 2 votes.");

  // Cy changes their mind with the keyboard: arrows move the pick within the radio group.
  await vote(cy, "Pizza or tacos?").getByRole("radio", { name: "Pizza" }).focus();
  await cy.keyboard.press("ArrowDown");
  await expect(vote(cy, "Pizza or tacos?").getByRole("radio", { name: "Tacos" })).toBeChecked();
  await expect.poll(() => results(ben, "Pizza or tacos?")).toEqual(["Pizza 0", "Tacos 2 Ada, Cy", "Sushi 0"]);
  // The change is read out to friends, politely and in one go.
  await expect(ben.getByTestId("vote-heard")).toContainText("“Pizza or tacos?”: Pizza 0, Tacos 2, Sushi 0.");

  // Ada takes hers back, then votes again while cut off from the room. It counts when she's back.
  await vote(ada, "Pizza or tacos?").getByTestId("vote-take-back").click();
  await expect.poll(() => results(ben, "Pizza or tacos?")).toEqual(["Pizza 0", "Tacos 1 Cy", "Sushi 0"]);
  await expect(vote(ada, "Pizza or tacos?").getByRole("radio", { name: "Pizza" })).toBeFocused();
  await hold(ada);
  await expect(ada.locator('[data-screen="call"][data-phase="reconnecting"]')).toBeVisible();
  await vote(ada, "Pizza or tacos?").getByRole("radio", { name: "Sushi" }).check();
  await release(ada);
  await expect(ada.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible();
  for (const page of [ada, ben, cy]) {
    await expect.poll(() => results(page, "Pizza or tacos?")).toEqual(["Pizza 0", "Tacos 1 Cy", "Sushi 1 Ada"]);
  }

  // Cy has focus on a radio when Ben closes the vote: the radios go, and focus lands on the question.
  await vote(cy, "Pizza or tacos?").getByRole("radio", { name: "Tacos" }).focus();
  await vote(ben, "Pizza or tacos?").getByTestId("vote-close").click();
  for (const page of [ada, ben, cy]) {
    await expect(vote(page, "Pizza or tacos?").getByTestId("vote-status")).toHaveText("Closed by Ben. A tie between Tacos and Sushi.");
    await expect(vote(page, "Pizza or tacos?").getByRole("radio")).toHaveCount(0);
  }
  await expect(vote(cy, "Pizza or tacos?").getByTestId("vote-question-text")).toBeFocused();
  await expect(cy.getByTestId("vote-heard")).toContainText("“Pizza or tacos?” closed. A tie between Tacos and Sushi.");
  await expect.poll(() => results(cy, "Pizza or tacos?")).toEqual(["Pizza 0", "Tacos 1 Cy", "Sushi 1 Ada"]);

  // The export lists it, and anyone may remove a closed vote.
  await cy.getByTestId("board-copy").click();
  const md = await cy.evaluate(() => navigator.clipboard.readText());
  expect(md).toContain("## Votes\n\n### Pizza or tacos?\n\nClosed by Ben. Started by Ben.\n\n- Pizza: 0 votes\n- Tacos: 1 vote (Cy)\n- Sushi: 1 vote (Ada)\n\nTie: Tacos, Sushi.\n");
  await vote(cy, "Pizza or tacos?").getByTestId("vote-remove").click();
  for (const page of [ada, ben, cy]) await expect(page.getByTestId("vote")).toHaveCount(0);
  await expect(cy.getByTestId("vote-new")).toBeFocused();
});

test("IME composition in the vote form survives friends' votes, and Enter waits for it", async ({ browser, baseURL }) => {
  const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
  const ada = await friend(browser, "Ada");
  const ben = await friend(browser, "Ben");
  await join(ada, url, "Ada");
  await join(ben, url, "Ben");
  for (const page of [ada, ben]) await page.getByTestId("board-toggle").click();
  await startVote(ben, "Pizza or tacos?", ["Pizza", "Tacos"]);
  await ada.getByTestId("vote-new").click();
  const cdp = await ada.context().newCDPSession(ada);

  // Composing the question while Ben's vote re-renders the panel: the composition stays put.
  await ada.getByTestId("vote-question").focus();
  await cdp.send("Input.imeSetComposition", { text: "nihao", selectionStart: 5, selectionEnd: 5 });
  await vote(ben, "Pizza or tacos?").getByRole("radio", { name: "Pizza" }).check();
  await expect.poll(() => results(ada, "Pizza or tacos?")).toEqual(["Pizza 1 Ben", "Tacos 0"]);
  await expect(ada.getByTestId("vote-question")).toHaveValue("nihao");
  await cdp.send("Input.insertText", { text: "你好吗" });
  await expect(ada.getByTestId("vote-question")).toHaveValue("你好吗");

  // Enter picks a candidate while an option is composing; it doesn't start the vote.
  const option = ada.getByTestId("vote-option").first();
  await option.focus();
  await cdp.send("Input.imeSetComposition", { text: "pi", selectionStart: 2, selectionEnd: 2 });
  const prevented = await option.evaluate((el) => !el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, isComposing: true, bubbles: true, cancelable: true })));
  expect(prevented).toBe(true);
  await expect(ada.getByTestId("vote-form")).toBeVisible();
  await cdp.send("Input.insertText", { text: "披萨" });
  await ada.getByTestId("vote-option").nth(1).fill("Tacos");
  await ada.getByTestId("vote-option").nth(1).press("Enter");
  await expect(vote(ben, "你好吗")).toBeVisible();
  await expect.poll(() => results(ben, "你好吗")).toEqual(["披萨 0", "Tacos 0"]);
});

test("leaving withdraws open votes, and a refused 10th vote restores the form", async ({ browser, baseURL }) => {
  const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
  const ada = await friend(browser, "Ada");
  const ben = await friend(browser, "Ben");
  await join(ada, url, "Ada");
  await join(ben, url, "Ben");
  for (const page of [ada, ben]) await page.getByTestId("board-toggle").click();

  // Start 9 votes; Ben votes on Q0 (open) and Q1 (then Ada closes Q1).
  for (let i = 0; i < 9; i++) await startVote(ada, `Q${i}?`, ["Yes", "No"]);
  await expect(ben.getByTestId("vote")).toHaveCount(9);
  await vote(ben, "Q0?").getByRole("radio", { name: "Yes" }).check();
  await vote(ben, "Q1?").getByRole("radio", { name: "No" }).check();
  await expect.poll(() => results(ada, "Q0?")).toEqual(["Yes 1 Ben", "No 0"]);
  await expect.poll(() => results(ada, "Q1?")).toEqual(["Yes 0", "No 1 Ben"]);
  await vote(ada, "Q1?").getByTestId("vote-close").click();
  await expect(vote(ben, "Q1?").getByTestId("vote-status")).toHaveText("Closed by Ada. No wins.");

  // Both open the 10th vote form; Ben disconnects briefly so Ada's 10th wins first, then Ben reconnects.
  await hold(ben);
  await expect(ben.locator('[data-screen="call"][data-phase="reconnecting"]')).toBeVisible();
  await ben.getByTestId("vote-new").click();
  await ben.getByTestId("vote-question").fill("Late dinner?");
  await ben.getByTestId("vote-option").nth(0).fill("Ramen");
  await ben.getByTestId("vote-option").nth(1).fill("Pho");
  await ben.getByTestId("vote-start").click();

  await startVote(ada, "Ada's tenth?", ["Alpha", "Beta"]);
  await expect(ada.getByTestId("vote")).toHaveCount(10);
  // Ada's count is optimistic, and her board sends after a short debounce. Ben's queued vote must not
  // reach the server first: wait until the server has accepted hers (her queue drains only on its "ok").
  await expect.poll(() => ada.evaluate(() => (window as unknown as { __streamroom: { board: { unsent: boolean } } }).__streamroom.board.unsent)).toBe(false);
  await release(ben);
  await expect(ben.locator('[data-screen="call"][data-phase="in-call"]')).toBeVisible();

  // Ben sees the capacity notice and gets his question and options restored in the form.
  await expect(ben.getByTestId("board-panel").locator("footer")).toContainText("The board holds up to 10 votes.");
  await expect(ben.getByTestId("vote-form")).toBeVisible();
  await expect(ben.getByTestId("vote-question")).toHaveValue("Late dinner?");
  await expect(ben.getByTestId("vote-option").nth(0)).toHaveValue("Ramen");
  await expect(ben.getByTestId("vote-option").nth(1)).toHaveValue("Pho");

  // Ben cancels the restored draft and leaves deliberately: his open ballot on Q0 is withdrawn, while closed Q1 keeps his ballot.
  await ben.getByRole("button", { name: "Cancel" }).click();
  await ben.getByTestId("leave").click();
  await expect(ben.locator('[data-screen="call"]')).toHaveCount(0);
  await expect.poll(() => results(ada, "Q0?")).toEqual(["Yes 0", "No 0"]);
  await expect.poll(() => results(ada, "Q1?")).toEqual(["Yes 0", "No 1 Ben"]);
});

test("vote screenshots", async ({ browser, baseURL }) => {
  const dir = process.env.BOARD_SHOTS;
  test.skip(!dir, "Set BOARD_SHOTS to a folder to take screenshots of the board.");
  const url = `${baseURL}/r/${await newRoom(baseURL!)}`;
  const ada = await friend(browser, "Ada");
  const ben = await friend(browser, "Ben");
  const cy = await friend(browser, "Cy");
  await join(ada, url, "Ada");
  await join(ben, url, "Ben");
  await join(cy, url, "Cy");
  for (const page of [ada, ben, cy]) await page.getByTestId("board-toggle").click();
  await startVote(ben, "Which game next?", ["Mario Kart", "Overcooked 2", "Jackbox"]);
  await startVote(ada, "Pizza or tacos?", ["Pizza", "Tacos"]);
  await vote(ada, "Pizza or tacos?").getByRole("radio", { name: "Tacos" }).check();
  await vote(ben, "Pizza or tacos?").getByRole("radio", { name: "Tacos" }).check();
  await vote(cy, "Pizza or tacos?").getByRole("radio", { name: "Pizza" }).check();
  await vote(ben, "Which game next?").getByRole("radio", { name: "Overcooked 2" }).check();
  await vote(cy, "Which game next?").getByRole("radio", { name: "Overcooked 2" }).check();
  await vote(ada, "Which game next?").getByRole("radio", { name: "Jackbox" }).check();
  await expect.poll(() => results(ada, "Which game next?")).toEqual(["Mario Kart 0", "Overcooked 2 2 Ben, Cy", "Jackbox 1 Ada"]);
  await expect.poll(() => results(ada, "Pizza or tacos?")).toEqual(["Pizza 1 Cy", "Tacos 2 Ada, Ben"]);
  for (const t of ["Book the table for Friday", "Bring snacks"]) {
    await ada.getByTestId("board-add").fill(t);
    await ada.getByTestId("board-add").press("Enter");
  }
  /** The board from the top, with the pointer out of the way and the bars done moving. */
  const shoot = async (name: string) => {
    await ada.mouse.move(0, 0);
    await ada.locator(".board-body").evaluate((el) => { el.scrollTop = 0; });
    await ada.waitForTimeout(400);
    await ada.screenshot({ path: `${dir}/${name}.png` });
  };
  await ada.setViewportSize({ width: 1280, height: 860 });
  await ada.getByTestId("board-add").blur();
  await shoot("votes-open-desktop");
  await ada.setViewportSize({ width: 390, height: 844 });
  await shoot("votes-open-phone");
  await ada.getByTestId("vote-new").click();
  await ada.getByTestId("vote-question").fill("Start at eight or nine?");
  await ada.getByTestId("vote-option").nth(0).fill("Eight");
  await ada.screenshot({ path: `${dir}/votes-form-phone.png` });
  await ada.getByRole("button", { name: "Cancel" }).click();
  await vote(ben, "Which game next?").getByTestId("vote-close").click();
  await vote(ada, "Pizza or tacos?").getByTestId("vote-close").click();
  await expect(vote(ada, "Which game next?").getByTestId("vote-status")).toHaveText("Closed by Ben. Overcooked 2 wins.");
  await shoot("votes-closed-phone");
  await ada.setViewportSize({ width: 1280, height: 860 });
  await shoot("votes-closed-desktop");
});
