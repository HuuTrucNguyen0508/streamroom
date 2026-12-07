import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Rooms, type Effect } from "../src/server/rooms.ts";
import { BOARD_COMPACT_POSITION, MAX_BOARD_ITEMS, MAX_BOARD_WRITERS, toBase64 } from "../src/shared/board.ts";
import { RESUME_GRACE_MS, type BoardReply, type BoardUpdate, type MemberState, type RoomId, type ServerMessage } from "../src/shared/protocol.ts";
import { MAX_VOTES, MAX_VOTE_OPTION, MAX_VOTE_QUESTION, voterKey } from "../src/shared/votes.ts";
import { BOARD_FLUSH_MS, Board, boardMarkdown, leaders, type BoardVote } from "../src/web/rtc/board.ts";

const ROOM = "AAAAAAAAAAAAAAAAAAAAAA" as RoomId;
const state: MemberState = { muted: false, hasMic: true, share: null };
const secretOf = (who: string) => `${who}${"_".repeat(22)}`.slice(0, 22);

interface Person {
  name: string;
  secret: string;
  conn: string;
  id: string;
  board: Board;
  notices: string[];
  remoteChanges: number;
  held: BoardUpdate[] | null;
  heldReplies: BoardReply[] | null;
}

/** Friends with real Boards, talking to a real Rooms server. Each browser has its own voter secret. */
function room() {
  const rooms = new Rooms({ maxMembers: 10 });
  const people: Person[] = [];
  const errors: ServerMessage[] = [];
  let conns = 0;

  const deliver = (effects: Effect[]) => {
    for (const e of effects) {
      if (e.kind !== "send") continue;
      const to = people.find((p) => p.conn === e.to);
      if (e.msg.t === "board") to?.board.receive(e.msg.update);
      if (e.msg.t === "board-snapshot") to?.board.receiveSnapshot(e.msg);
      if (e.msg.t === "board-reply") {
        if (e.msg.code !== "ok" && e.msg.code !== "board_stale") errors.push(e.msg);
        if (to?.heldReplies) to.heldReplies.push(e.msg as BoardReply);
        else to?.board.reply(e.msg as BoardReply);
      }
    }
  };

  const join = (p: Person) => {
    p.conn = `c${++conns}`;
    const r = rooms.join(p.conn, ROOM, p.name, state, null, false, p.board.writerId, p.secret);
    const joined = r.effects.find((e) => e.kind === "send" && e.to === p.conn && e.msg.t === "joined");
    if (joined?.kind !== "send" || joined.msg.t !== "joined") throw new Error("join failed");
    p.id = joined.msg.you;
    deliver(r.effects.filter((e) => e !== joined));
    p.board.joined(joined.msg.boardEpoch, {
      board: joined.msg.board, generation: joined.msg.boardGeneration, settled: joined.msg.boardSettled,
      splitStaging: joined.msg.boardSplitStaging === true,
      ...(joined.msg.boardBallotRev !== undefined ? { ballotRev: joined.msg.boardBallotRev } : {}),
    });
  };

  return {
    rooms,
    errors,
    /** `browser` names whose voter secret this tab shares: two tabs in one browser share one. */
    arrive(name: string, browser = name): Person {
      const p: Person = {
        name, secret: secretOf(browser), conn: "", id: "", notices: [], remoteChanges: 0, held: null, heldReplies: null,
        board: new Board({
          send: (update) => {
            if (p.held) p.held.push(update);
            else deliver(rooms.board(p.conn, update));
          },
          changed: (remote) => { if (remote) p.remoteChanges++; },
          notice: (message) => { p.notices.push(message); },
          name: () => p.name,
          voter: () => voterKey(ROOM, p.secret),
          host: () => rooms.info(ROOM)?.hostId === p.id,
        }),
      };
      people.push(p);
      join(p);
      return p;
    },
    drop(p: Person) {
      p.board.offline();
      deliver(rooms.leave(p.conn));
    },
    rejoin: join,
    /** Hold this tab's outgoing updates, to send them later all at once. */
    hold(p: Person) { p.held = []; },
    release(p: Person) {
      const held = p.held ?? [];
      p.held = null;
      for (const update of held) deliver(rooms.board(p.conn, update));
    },
    sweep() {
      deliver(rooms.sweep());
    },
  };
}

const settle = () => vi.advanceTimersByTime(BOARD_FLUSH_MS * 3);
const only = (b: Board) => b.content.votes[0]!;
const tally = (vote: BoardVote) => Object.fromEntries(vote.options.map((o) => [o.text, o.voters]));
const option = (vote: BoardVote, text: string) => vote.options.find((o) => o.text === text)!.id;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** Ada (the host), Ben and Cy, with Ben's "Pizza or tacos?" on the board. */
function pizzaVote() {
  const r = room();
  const ada = r.arrive("Ada");
  const ben = r.arrive("Ben");
  const cy = r.arrive("Cy");
  expect(ben.board.startVote("Pizza or tacos?", ["Pizza", "Tacos", " "])).toBeNull();
  settle();
  const vote = only(ada.board);
  return { r, ada, ben, cy, vote, pizza: option(vote, "Pizza"), tacos: option(vote, "Tacos") };
}

describe("starting a vote", () => {
  it("shows a friend's vote with its question, options and who started it", () => {
    const { ada, ben, vote } = pizzaVote();
    expect(vote).toMatchObject({ question: "Pizza or tacos?", by: "Ben", mine: false, closed: false, closedBy: null, choice: null, total: 0 });
    expect(vote.options.map((o) => o.text)).toEqual(["Pizza", "Tacos"]);
    expect(only(ben.board).mine).toBe(true);
    expect(ada.remoteChanges).toBeGreaterThan(0);
  });

  it("refuses a vote without a question, with too few, too many or repeated options, or too long", () => {
    const r = room();
    const ada = r.arrive("Ada");
    expect(ada.board.startVote(" ", ["a", "b"])).toBe("no_question");
    expect(ada.board.startVote("Q?", ["a", " "])).toBe("vote_options");
    expect(ada.board.startVote("Q?", ["a", "b", "c", "d", "e", "f", "g"])).toBe("vote_options");
    expect(ada.board.startVote("Q?", ["Pizza", "pizza"])).toBe("vote_options");
    expect(ada.board.startVote("q".repeat(MAX_VOTE_QUESTION + 1), ["a", "b"])).toBe("vote_too_long");
    expect(ada.board.startVote("Q?", ["o".repeat(MAX_VOTE_OPTION + 1), "b"])).toBe("vote_too_long");
    expect(ada.board.startVote("Line\none?", ["a\tb", "c"])).toBeNull();
    expect(only(ada.board).question).toBe("Line one?");
  });

  it(`holds ${MAX_VOTES} votes, and the server refuses one more started at the same moment`, () => {
    const r = room();
    const ada = r.arrive("Ada");
    const ben = r.arrive("Ben");
    for (let i = 0; i < MAX_VOTES - 1; i++) ada.board.startVote(`Q${i}?`, ["yes", "no"]);
    settle();
    expect(ben.board.content.votes).toHaveLength(MAX_VOTES - 1);
    r.hold(ben);
    expect(ada.board.startVote("Ada's tenth?", ["yes", "no"])).toBeNull();
    expect(ben.board.startVote("Ben's tenth?", ["yes", "no"])).toBeNull();
    settle();
    expect(ada.board.startVote("Eleventh?", ["yes", "no"])).toBe("too_many_votes");
    r.release(ben);
    settle();
    expect(ben.notices).toEqual([`Couldn't share your new vote. The board holds up to ${MAX_VOTES} votes.`]);
    expect(ben.board.refusedVotes).toEqual([expect.objectContaining({ question: "Ben's tenth?", options: ["yes", "no"] })]);
    ben.board.dismissRefusedVote(ben.board.refusedVotes[0]!.id);
    expect(ben.board.refusedVotes).toEqual([]);
    for (const p of [ada, ben]) {
      expect(p.board.content.votes).toHaveLength(MAX_VOTES);
      expect(p.board.content.votes[0]!.question).toBe("Ada's tenth?");
    }
  });

  it("never re-creates a removed poll after receipt eviction and compaction, restoring it into the form instead", async () => {
    const Y = await import("yjs");
    const { toBase64 } = await import("../src/shared/board.ts");
    const r = room();
    const ada = r.arrive("Ada");
    const ben = r.arrive("Ben");
    ben.heldReplies = [];
    expect(ben.board.startVote("Movie night?", ["Dune", "Spirited Away"])).toBeNull();
    settle();
    // Server accepted Ben's poll (Ada sees it), then host Ada removes it before Ben hears back.
    expect(ada.board.content.votes).toHaveLength(1);
    const createdId = ada.board.content.votes[0]!.id;
    r.drop(ben);
    ada.board.removeVote(createdId);
    settle();
    expect(ada.board.content.votes).toEqual([]);

    // Evict Ben's receipt from the 256-writer LRU and force compaction to generation 1.
    for (let i = 0; i < MAX_BOARD_WRITERS; i++) {
      const conn = `evict-${i}`;
      r.rooms.join(conn, ROOM, "Other", state, null);
      r.rooms.board(conn, { t: "board", generation: 0, seq: 1, update: "AAA=" });
      r.rooms.leave(conn, true);
    }
    const seed = new Y.Doc();
    const compactRow = new Y.Map<unknown>();
    for (const [k, v] of Object.entries({
      id: "c-vote", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
    })) compactRow.set(k, v);
    seed.getArray("items").push([compactRow]);
    const seeder = r.arrive("Seed");
    const compacted = r.rooms.board(seeder.conn, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
    seed.destroy();
    expect(compacted.some((e) => e.kind === "send" && e.msg.t === "board-snapshot" && e.msg.generation === 1)).toBe(true);
    for (const e of compacted) {
      if (e.kind === "send" && e.to === ada.conn && e.msg.t === "board-snapshot") ada.board.receiveSnapshot(e.msg);
    }

    ben.heldReplies = null;
    r.rejoin(ben);
    settle();
    // The removed poll must not be re-created; Ben gets its question and options restored in the form.
    expect(ada.board.content.votes).toEqual([]);
    expect(ben.board.content.votes).toEqual([]);
    expect(ben.board.refusedVotes).toEqual([expect.objectContaining({ question: "Movie night?", options: ["Dune", "Spirited Away"] })]);
    expect(ben.notices).toEqual(["Couldn't confirm your new vote. Its question and options are restored in the form."]);
    expect(r.errors).toEqual([]);
  });
});

describe("voting", () => {
  it("counts two friends voting at the same moment", () => {
    const { r, ada, ben, cy, pizza, tacos } = pizzaVote();
    r.hold(ben);
    r.hold(cy);
    ben.board.castVote(only(ben.board).id, pizza);
    cy.board.castVote(only(cy.board).id, tacos);
    settle();
    r.release(cy);
    r.release(ben);
    settle();
    for (const p of [ada, ben, cy]) {
      expect(tally(only(p.board))).toEqual({ Pizza: ["Ben"], Tacos: ["Cy"] });
      expect(only(p.board).total).toBe(2);
    }
    expect(only(ben.board).choice).toBe(pizza);
    expect(only(ada.board).choice).toBeNull();
    expect(r.errors).toEqual([]);
  });

  it("changes a vote, and takes it back", () => {
    const { ada, cy, vote, pizza, tacos } = pizzaVote();
    cy.board.castVote(vote.id, pizza);
    settle();
    expect(tally(only(ada.board))).toEqual({ Pizza: ["Cy"], Tacos: [] });
    cy.board.castVote(vote.id, tacos);
    settle();
    expect(tally(only(ada.board))).toEqual({ Pizza: [], Tacos: ["Cy"] });
    expect(only(cy.board).choice).toBe(tacos);
    cy.board.castVote(vote.id, null);
    settle();
    expect(tally(only(ada.board))).toEqual({ Pizza: [], Tacos: [] });
    expect(only(cy.board)).toMatchObject({ choice: null, total: 0 });
  });

  it("gives two tabs of one browser one ballot, even when they vote at the same moment", () => {
    const { r, ada, vote, pizza, tacos } = pizzaVote();
    const tab1 = r.arrive("Dee", "dee");
    const tab2 = r.arrive("Dee", "dee");
    r.hold(tab1);
    r.hold(tab2);
    tab1.board.castVote(vote.id, pizza);
    tab2.board.castVote(vote.id, tacos);
    settle();
    r.release(tab1);
    r.release(tab2);
    settle();
    const seen = [ada, tab1, tab2].map((p) => only(p.board));
    for (const v of seen) expect(v.total).toBe(1);
    expect(new Set(seen.map((v) => JSON.stringify(tally(v)))).size).toBe(1);
    // Both tabs agree on the one choice, and either can change it.
    expect(only(tab1.board).choice).toBe(only(tab2.board).choice);
    tab1.board.castVote(vote.id, pizza);
    settle();
    expect(only(tab2.board).choice).toBe(pizza);
    tab2.board.castVote(vote.id, null);
    settle();
    expect(only(tab1.board)).toMatchObject({ choice: null, total: 0 });
    expect(r.errors).toEqual([]);
  });

  it("notices when taking back a vote races with another tab changing the choice", () => {
    const { r, ada, vote, pizza, tacos } = pizzaVote();
    const tab1 = r.arrive("Dee", "dee");
    const tab2 = r.arrive("Dee", "dee");
    tab1.board.castVote(vote.id, pizza);
    settle();
    expect(only(tab2.board).choice).toBe(pizza);

    // Concurrent live race: tab1 withdraws while tab2 changes to Tacos; tab2 wins first.
    r.hold(tab1);
    tab1.board.castVote(vote.id, null);
    settle();
    tab2.board.castVote(vote.id, tacos);
    settle();
    r.release(tab1);
    settle();
    for (const p of [ada, tab1, tab2]) {
      expect(tally(only(p.board))).toEqual({ Pizza: [], Tacos: ["Dee"] });
    }
    expect(only(tab1.board).choice).toBe(tacos);
    expect(tab1.notices).toEqual(["Your vote wasn't taken back because another tab changed it."]);
  });

  it.each([false, true])("does not let an offline withdrawal erase a newer choice from another tab (compacted: %s)", async (compact) => {
    const Y = await import("yjs");
    const { toBase64 } = await import("../src/shared/board.ts");
    const { r, ada, vote, pizza, tacos } = pizzaVote();
    const tab1 = r.arrive("Dee", "dee");
    const tab2 = r.arrive("Dee", "dee");
    tab1.board.castVote(vote.id, pizza);
    settle();

    r.drop(tab1);
    tab1.board.castVote(vote.id, null);
    tab2.board.castVote(vote.id, tacos);
    settle();

    if (compact) {
      const seed = new Y.Doc();
      const compactRow = new Y.Map<unknown>();
      for (const [k, v] of Object.entries({
        id: "c-withdraw", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
      })) compactRow.set(k, v);
      seed.getArray("items").push([compactRow]);
      const seeder = r.arrive("Seed");
      const compacted = r.rooms.board(seeder.conn, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
      seed.destroy();
      expect(compacted.some((e) => e.kind === "send" && e.msg.t === "board-snapshot" && e.msg.generation === 1)).toBe(true);
      for (const e of compacted) {
        if (e.kind === "send" && e.msg.t === "board-snapshot") {
          for (const p of [ada, tab2]) if (p.conn === e.to) p.board.receiveSnapshot(e.msg);
        }
      }
    }

    r.rejoin(tab1);
    settle();
    for (const p of [ada, tab1, tab2]) {
      expect(tally(only(p.board))).toEqual({ Pizza: [], Tacos: ["Dee"] });
    }
    expect(only(tab1.board).choice).toBe(tacos);
    expect(tab1.notices).toEqual(["Your vote wasn't taken back because another tab changed it."]);
  });

  it("does not let an old withdrawal erase a newer same-option ballot after compaction", async () => {
    const Y = await import("yjs");
    const { toBase64 } = await import("../src/shared/board.ts");
    const { r, ada, vote, pizza, tacos } = pizzaVote();
    const tab1 = r.arrive("Dee", "dee");
    const tab2 = r.arrive("Dee", "dee");
    tab1.board.castVote(vote.id, pizza);
    settle();

    // Tab1 drops and queues a withdrawal of the original Pizza ballot.
    r.drop(tab1);
    tab1.board.castVote(vote.id, null);

    // Tab2 changes to Tacos and then back to Pizza (new version nonce), then the board compacts.
    tab2.board.castVote(vote.id, tacos);
    settle();
    tab2.board.castVote(vote.id, pizza);
    settle();

    const seed = new Y.Doc();
    const compactRow = new Y.Map<unknown>();
    for (const [k, v] of Object.entries({
      id: "c-same-opt", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
    })) compactRow.set(k, v);
    seed.getArray("items").push([compactRow]);
    const seeder = r.arrive("Seed");
    const compacted = r.rooms.board(seeder.conn, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
    seed.destroy();
    expect(compacted.some((e) => e.kind === "send" && e.msg.t === "board-snapshot" && e.msg.generation === 1)).toBe(true);
    for (const e of compacted) {
      if (e.kind === "send" && e.msg.t === "board-snapshot") {
        for (const p of [ada, tab2]) if (p.conn === e.to) p.board.receiveSnapshot(e.msg);
      }
    }

    r.rejoin(tab1);
    settle();
    for (const p of [ada, tab1, tab2]) {
      expect(tally(only(p.board))).toEqual({ Pizza: ["Dee"], Tacos: [] });
    }
    expect(only(tab1.board).choice).toBe(pizza);
    expect(tab1.notices).toEqual(["Your vote wasn't taken back because another tab changed it."]);
  });

  it("lets a single tab change then withdraw across a same-generation rebase without self-conflict", () => {
    const { r, ada, cy, vote, pizza, tacos } = pizzaVote();
    ada.board.addItem("Temp row");
    cy.board.castVote(vote.id, pizza);
    settle();
    const rowId = ada.board.content.items[0]!.id;

    // Cy drops, touches a row Ada removes (forcing a same-generation target rebase), then changes and withdraws.
    r.drop(cy);
    ada.board.remove(rowId);
    settle();
    cy.board.setDone(rowId, true);
    cy.board.castVote(vote.id, tacos);
    cy.board.castVote(vote.id, null);

    r.rejoin(cy);
    settle();
    for (const p of [ada, cy]) {
      expect(tally(only(p.board))).toEqual({ Pizza: [], Tacos: [] });
    }
    expect(only(cy.board).choice).toBeNull();
    expect(cy.notices.some((n) => n.includes("another tab"))).toBe(false);
  });

  it.each([
    [false, "tab1-higher"],
    [false, "tab2-higher"],
    [true, "tab1-higher"],
    [true, "tab2-higher"],
  ] as const)("cancels an unsent offline cast + take-back instead of erasing a newer sibling ballot (had prior: %s, order: %s)", (hadPrior, order) => {
    const { r, ada, vote, pizza, tacos } = pizzaVote();
    const tab1 = r.arrive("Dee", "dee");
    const tab2 = r.arrive("Dee", "dee");
    const stagingOf = (b: Board) => (b as unknown as { staging: Y.Doc }).staging;
    stagingOf(tab1.board).clientID = order === "tab1-higher" ? 200_000 : 100_000;
    stagingOf(tab2.board).clientID = order === "tab1-higher" ? 100_000 : 200_000;

    if (hadPrior) {
      tab1.board.castVote(vote.id, tacos);
      settle();
      expect(tally(only(ada.board))).toEqual({ Pizza: [], Tacos: ["Dee"] });
    }

    // Tab1 goes offline, picks Pizza, and takes it back before any update is sent.
    r.drop(tab1);
    expect(tab1.board.castVote(vote.id, pizza)).toBeNull();
    expect(tab1.board.castVote(vote.id, null)).toBeNull();

    // Tab2 casts a newer ballot (Pizza -> Tacos if prior was Tacos, or Tacos if none).
    if (hadPrior) {
      tab2.board.castVote(vote.id, pizza);
      settle();
    }
    tab2.board.castVote(vote.id, tacos);
    settle();
    expect(tally(only(ada.board))).toEqual({ Pizza: [], Tacos: ["Dee"] });

    // Reconnecting Tab1 must keep Tab2's newer Tacos ballot and report ballot_changed.
    r.rejoin(tab1);
    settle();
    for (const p of [ada, tab1, tab2]) {
      expect(tally(only(p.board))).toEqual({ Pizza: [], Tacos: ["Dee"] });
    }
    expect(only(tab1.board).choice).toBe(tacos);
    expect(tab1.notices).toEqual(["Your vote wasn't taken back because another tab changed it."]);
  });

  it("replays a vote made offline onto the board as it is when the voter is back", () => {
    const { r, ada, ben, cy, vote, pizza, tacos } = pizzaVote();
    r.drop(cy);
    cy.board.castVote(vote.id, tacos);
    cy.board.castVote(vote.id, pizza);
    ada.board.castVote(vote.id, pizza);
    ben.board.castVote(vote.id, tacos);
    // Ben also starts another vote; it compacts nothing, but it's news Cy missed.
    ben.board.startVote("Which game next?", ["Chess", "Go"]);
    settle();
    expect(cy.board.unsent).toBe(true);
    r.rejoin(cy);
    settle();
    for (const p of [ada, ben, cy]) {
      const v = p.board.content.votes.find((x) => x.id === vote.id)!;
      expect(tally(v)).toEqual({ Pizza: ["Ada", "Cy"], Tacos: ["Ben"] });
    }
    expect(cy.board.unsent).toBe(false);
    expect(cy.notices).toEqual([]);
  });

  it("replays offline votes after the server compacted the board", () => {
    const { r, ada, ben, cy, vote, pizza } = pizzaVote();
    r.drop(cy);
    cy.board.castVote(vote.id, pizza);
    ada.board.castVote(vote.id, pizza);
    // Enough moves in one gap that the server compacts, which gives the board a new generation.
    for (const t of ["one", "two"]) ada.board.addItem(t);
    settle();
    const id = ada.board.content.items[1]!.id;
    for (let i = 0; i < BOARD_COMPACT_POSITION * 2 && ada.board.content.items.length; i++) {
      ada.board.move(id, i % 2 === 0 ? -1 : 1);
      settle();
    }
    expect(ben.board.content.items).toHaveLength(2);
    r.rejoin(cy);
    settle();
    for (const p of [ada, ben, cy]) expect(tally(only(p.board))).toEqual({ Pizza: ["Ada", "Cy"], Tacos: [] });
    expect(cy.notices).toEqual([]);
  });

  it("never replays a queued ballot onto a different poll that reuses the same id", async () => {
    const Y = await import("yjs");
    const { toBase64 } = await import("../src/shared/board.ts");
    const { r, cy, vote, pizza } = pizzaVote();
    r.drop(cy);
    cy.board.castVote(vote.id, pizza);
    // Simulate a compacted snapshot where a different poll sits under the same id.
    const forged = new Y.Doc();
    const map = new Y.Map<unknown>();
    for (const [k, v] of Object.entries({
      id: vote.id,
      question: "Different poll?",
      options: [{ id: pizza, text: "Yes" }, { id: "b", text: "No" }],
      creator: voterKey(ROOM, secretOf("Ben")),
      by: "Ben",
      closed: false,
      closedBy: null,
    })) map.set(k, v);
    forged.getArray("votes").push([map]);
    cy.board.receiveSnapshot({ board: toBase64(Y.encodeStateAsUpdate(forged)), generation: 1, settled: null });
    forged.destroy();
    expect(only(cy.board).question).toBe("Different poll?");
    expect(only(cy.board).total).toBe(0);
    expect(only(cy.board).choice).toBeNull();
    expect(cy.notices.length).toBeGreaterThan(0);
  });

  it("does not silently re-cast an unconfirmed ballot after sweep, receipt eviction, and compaction", async () => {
    const Y = await import("yjs");
    const { toBase64 } = await import("../src/shared/board.ts");
    const { r, ada, cy, vote, pizza } = pizzaVote();

    // Cy casts Pizza; the server accepts it, but the ACK is lost.
    cy.heldReplies = [];
    cy.board.castVote(vote.id, pizza);
    settle();
    expect(tally(only(ada.board))).toEqual({ Pizza: ["Cy"], Tacos: [] });

    // Cy drops past grace, so the server withdraws Cy's open ballot.
    r.drop(cy);
    vi.advanceTimersByTime(RESUME_GRACE_MS + 1);
    r.sweep();
    expect(tally(only(ada.board))).toEqual({ Pizza: [], Tacos: [] });

    // Evict Cy's receipt and compact the board.
    for (let i = 0; i < MAX_BOARD_WRITERS; i++) {
      const conn = `evict-cast-${i}`;
      r.rooms.join(conn, ROOM, "Other", state, null);
      r.rooms.board(conn, { t: "board", generation: 0, seq: 1, update: "AAA=" });
      r.rooms.leave(conn, true);
    }
    const seed = new Y.Doc();
    const compactRow = new Y.Map<unknown>();
    for (const [k, v] of Object.entries({
      id: "c-uncertain-cast", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
    })) compactRow.set(k, v);
    seed.getArray("items").push([compactRow]);
    const seeder = r.arrive("Seed");
    const compacted = r.rooms.board(seeder.conn, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
    seed.destroy();
    expect(compacted.some((e) => e.kind === "send" && e.msg.t === "board-snapshot" && e.msg.generation === 1)).toBe(true);
    for (const e of compacted) {
      if (e.kind === "send" && e.msg.t === "board-snapshot" && e.to === ada.conn) ada.board.receiveSnapshot(e.msg);
    }

    // Cy reconnects: the swept ballot stays withdrawn, and Cy sees the uncertain-vote notice.
    cy.heldReplies = null;
    r.rejoin(cy);
    settle();
    expect(tally(only(ada.board))).toEqual({ Pizza: [], Tacos: [] });
    expect(tally(only(cy.board))).toEqual({ Pizza: [], Tacos: [] });
    expect(only(cy.board).choice).toBeNull();
    expect(cy.board.uncertainVotes).toEqual([vote.id]);
    expect(cy.notices).toEqual(["Your vote may not have counted. Vote again."]);

    // Voting again clears the uncertain state and counts normally.
    cy.board.castVote(vote.id, pizza);
    settle();
    expect(cy.board.uncertainVotes).toEqual([]);
    expect(tally(only(ada.board))).toEqual({ Pizza: ["Cy"], Tacos: [] });
  });

  it("does not let an unconfirmed cast overwrite a newer choice from another tab after receipt eviction and compaction", async () => {
    const Y = await import("yjs");
    const { toBase64 } = await import("../src/shared/board.ts");
    const { r, ada, vote, pizza, tacos } = pizzaVote();
    const tab1 = r.arrive("Dee", "dee");
    const tab2 = r.arrive("Dee", "dee");

    // Tab1 casts Pizza; ACK is lost and tab1 drops.
    tab1.heldReplies = [];
    tab1.board.castVote(vote.id, pizza);
    settle();
    r.drop(tab1);

    // Tab2 changes the voter's choice to Tacos.
    tab2.board.castVote(vote.id, tacos);
    settle();
    expect(tally(only(ada.board))).toEqual({ Pizza: [], Tacos: ["Dee"] });

    // Evict tab1's receipt and compact.
    for (let i = 0; i < MAX_BOARD_WRITERS; i++) {
      const conn = `evict-tab1-${i}`;
      r.rooms.join(conn, ROOM, "Other", state, null);
      r.rooms.board(conn, { t: "board", generation: 0, seq: 1, update: "AAA=" });
      r.rooms.leave(conn, true);
    }
    const seed = new Y.Doc();
    const compactRow = new Y.Map<unknown>();
    for (const [k, v] of Object.entries({
      id: "c-uncertain-tab", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
    })) compactRow.set(k, v);
    seed.getArray("items").push([compactRow]);
    const seeder = r.arrive("Seed");
    const compacted = r.rooms.board(seeder.conn, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
    seed.destroy();
    for (const e of compacted) {
      if (e.kind === "send" && e.msg.t === "board-snapshot") {
        for (const p of [ada, tab2]) if (p.conn === e.to) p.board.receiveSnapshot(e.msg);
      }
    }

    // Tab1 reconnects: Tab2's newer Tacos choice stays intact, and Tab1 gets the uncertain notice.
    tab1.heldReplies = null;
    r.rejoin(tab1);
    settle();
    for (const p of [ada, tab1, tab2]) {
      expect(tally(only(p.board))).toEqual({ Pizza: [], Tacos: ["Dee"] });
    }
    expect(only(tab1.board).choice).toBe(tacos);
    expect(tab1.board.uncertainVotes).toEqual([vote.id]);
    expect(tab1.notices).toEqual(["Your vote counts for “Tacos”. Your earlier change couldn't be confirmed."]);

    // Once a sibling tab picks the intended option (Pizza), the uncertain notice clears automatically.
    tab2.board.castVote(vote.id, pizza);
    settle();
    expect(only(tab1.board).choice).toBe(pizza);
    expect(tab1.board.uncertainVotes).toEqual([]);
  });

  it("shows no uncertain-cast notice when the authoritative ballot already has the intended option under a newer ver", () => {
    const { r, ada, vote, pizza, tacos } = pizzaVote();
    const tab1 = r.arrive("Dee", "dee");
    const tab2 = r.arrive("Dee", "dee");

    // Tab1 tries to cast Pizza, but the send is lost before reaching the server.
    r.hold(tab1);
    tab1.board.castVote(vote.id, pizza);
    settle();
    expect(tab1.held).toHaveLength(1);
    r.drop(tab1);
    tab1.held = null;

    // Tab2 sets Tacos and then Pizza (so Pizza now counts with a newer ver than tab1's lost cast).
    tab2.board.castVote(vote.id, tacos);
    settle();
    tab2.board.castVote(vote.id, pizza);
    settle();
    expect(tally(only(ada.board))).toEqual({ Pizza: ["Dee"], Tacos: [] });

    // Tab1 reconnects: Pizza already counts, so no uncertain-vote notice or banner fires.
    r.rejoin(tab1);
    settle();
    expect(only(tab1.board).choice).toBe(pizza);
    expect(tab1.board.uncertainVotes).toEqual([]);
    expect(tab1.notices).toEqual([]);
  });

  it("withdraws the prior counted ballot when a take-back was queued behind a dropped uncertain cast", () => {
    const { r, ada, cy, vote, pizza, tacos } = pizzaVote();

    // Cy votes Tacos, which counts, then reloads into a fresh Board with the same voter key.
    cy.board.castVote(vote.id, tacos);
    settle();
    expect(tally(only(ada.board))).toEqual({ Pizza: [], Tacos: ["Cy"] });
    r.drop(cy);
    const reloaded = r.arrive("Cy", "Cy");
    expect(only(reloaded.board).choice).toBe(tacos);

    // Reloaded tab changes to Pizza, the send is lost, then user takes back the vote offline.
    r.hold(reloaded);
    reloaded.board.castVote(vote.id, pizza);
    settle();
    expect(reloaded.held).toHaveLength(1);
    r.drop(reloaded);
    reloaded.held = null;
    expect(reloaded.board.castVote(vote.id, null)).toBeNull();

    // On rejoin, the take-back retargets to Tacos (what Pizza was replacing) and withdraws it cleanly.
    r.rejoin(reloaded);
    settle();
    expect(tally(only(ada.board))).toEqual({ Pizza: [], Tacos: [] });
    expect(tally(only(reloaded.board))).toEqual({ Pizza: [], Tacos: [] });
    expect(only(reloaded.board).choice).toBeNull();
    expect(reloaded.board.uncertainVotes).toEqual([]);
    expect(reloaded.notices).toEqual([]);
  });

  it.each([
    [true, "tab1-higher"],
    [true, "tab2-higher"],
    [false, "tab1-higher"],
    [false, "tab2-higher"],
  ] as const)("keeps another tab's newer ballot when a take-back behind a dropped cast retargets (had prior ballot: %s, order: %s)", (hadPrior, order) => {
    const { r, ada, vote, pizza, tacos } = pizzaVote();
    const tab1 = r.arrive("Dee", "dee");
    const tab2 = r.arrive("Dee", "dee");
    const stagingOf = (b: Board) => (b as unknown as { staging: Y.Doc }).staging;
    stagingOf(tab1.board).clientID = order === "tab1-higher" ? 200_000 : 100_000;
    stagingOf(tab2.board).clientID = order === "tab1-higher" ? 100_000 : 200_000;

    if (hadPrior) {
      tab1.board.castVote(vote.id, tacos);
      settle();
      expect(tally(only(ada.board))).toEqual({ Pizza: [], Tacos: ["Dee"] });
    }

    // Tab1 casts Pizza, the send is lost, then Tab1 queues a take-back while offline.
    r.hold(tab1);
    tab1.board.castVote(vote.id, pizza);
    settle();
    expect(tab1.held).toHaveLength(1);
    r.drop(tab1);
    tab1.held = null;
    expect(tab1.board.castVote(vote.id, null)).toBeNull();

    // Meanwhile Tab2 casts a newer choice (Pizza -> Tacos if prior was Tacos, or Tacos if none).
    if (hadPrior) {
      tab2.board.castVote(vote.id, pizza);
      settle();
    }
    tab2.board.castVote(vote.id, tacos);
    settle();
    expect(tally(only(ada.board))).toEqual({ Pizza: [], Tacos: ["Dee"] });

    // On rejoin, Tab2's newer Tacos ballot has a different ver from what Tab1 saw, so it stays and Tab1 is told.
    r.rejoin(tab1);
    settle();
    for (const p of [ada, tab1, tab2]) {
      expect(tally(only(p.board))).toEqual({ Pizza: [], Tacos: ["Dee"] });
    }
    expect(tab1.notices).toEqual(["Your vote wasn't taken back because another tab changed it."]);
  });

  it.each([false, true])("does not resurrect a withdrawn ballot when an older receipt exists (compacted: %s)", (compact) => {
    const { r, ada, vote, pizza, tacos } = pizzaVote();
    const tab1 = r.arrive("Dee", "dee");
    const tab2 = r.arrive("Dee", "dee");

    // Tab1 acks an unrelated checklist edit so the server holds a seq 1 receipt for Tab1.
    expect(tab1.board.addItem("Bring napkins")).toBeNull();
    settle();
    expect(tab1.board.unsent).toBe(false);

    // Tab1 casts Pizza (seq 2), but the update is lost before reaching the server.
    r.hold(tab1);
    tab1.board.castVote(vote.id, pizza);
    settle();
    expect(tab1.held).toHaveLength(1);
    r.drop(tab1);
    tab1.held = null;

    // While Tab1 is away, Tab2 casts Tacos and withdraws it, leaving no ballot for Dee.
    tab2.board.castVote(vote.id, tacos);
    settle();
    tab2.board.castVote(vote.id, null);
    settle();
    expect(tally(only(ada.board))).toEqual({ Pizza: [], Tacos: [] });

    if (compact) {
      const seed = new Y.Doc();
      const compactRow = new Y.Map<unknown>();
      for (const [k, v] of Object.entries({
        id: "c-old-receipt", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
      })) compactRow.set(k, v);
      seed.getArray("items").push([compactRow]);
      const seeder = r.arrive("Seed");
      const compacted = r.rooms.board(seeder.conn, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
      seed.destroy();
      for (const e of compacted) {
        if (e.kind === "send" && e.msg.t === "board-snapshot") {
          for (const p of [ada, tab2]) if (p.conn === e.to) p.board.receiveSnapshot(e.msg);
        }
      }
    }

    // Tab1 reconnects: the stale seq 1 receipt must not confirm seq 2 or resurrect Pizza.
    r.rejoin(tab1);
    settle();
    for (const p of [ada, tab1, tab2]) {
      expect(tally(only(p.board))).toEqual({ Pizza: [], Tacos: [] });
    }
    expect(only(tab1.board).choice).toBeNull();
    expect(tab1.board.uncertainVotes).toEqual([vote.id]);
    expect(tab1.notices).toEqual(["Your vote may not have counted. Vote again."]);
  });

  it.each([
    [true, false],
    [false, false],
    [true, true],
  ] as const)("replays an in-flight vote when another member compacts the board (had prior receipt: %s, after slow_down: %s)", (hadPrior, afterSlowDown) => {
    const { r, ada, vote, pizza } = pizzaVote();
    const dee = r.arrive("Dee");
    if (hadPrior) {
      expect(dee.board.addItem("Bring napkins")).toBeNull();
      settle();
      expect(dee.board.unsent).toBe(false);
    }

    r.hold(dee);
    expect(dee.board.castVote(vote.id, pizza)).toBeNull();
    settle();
    expect(dee.held).toHaveLength(1);
    if (afterSlowDown) {
      dee.board.reply({ t: "board-reply", seq: dee.held![0]!.seq, code: "board_slow_down" });
    }

    // Another member triggers compaction before the server processes Dee's cast.
    const seed = new Y.Doc();
    const compactRow = new Y.Map<unknown>();
    for (const [k, v] of Object.entries({
      id: "c-live-vote", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
    })) compactRow.set(k, v);
    seed.getArray("items").push([compactRow]);
    const seeder = r.arrive("Seed");
    const compacted = r.rooms.board(seeder.conn, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
    seed.destroy();
    for (const e of compacted) {
      if (e.kind === "send" && e.msg.t === "board-snapshot") {
        for (const p of [ada, dee]) if (p.conn === e.to) p.board.receiveSnapshot(e.msg);
      }
    }

    // Release Dee's held gen-0 cast (server answers board_stale) and let the replayed gen-1 cast settle.
    r.release(dee);
    settle();
    settle();
    for (const p of [ada, dee]) {
      expect(tally(only(p.board))).toEqual({ Pizza: ["Dee"], Tacos: [] });
    }
    expect(only(dee.board).choice).toBe(pizza);
    expect(dee.board.uncertainVotes).toEqual([]);
    expect(dee.notices).toEqual([]);
  });

  it("replays a single-tab lost cast on a short drop when an older receipt proves it never landed", () => {
    const { r, ada, vote, pizza } = pizzaVote();
    const dee = r.arrive("Dee");
    expect(dee.board.addItem("Bring napkins")).toBeNull();
    settle();

    r.hold(dee);
    expect(dee.board.castVote(vote.id, pizza)).toBeNull();
    settle();
    expect(dee.held).toHaveLength(1);
    r.drop(dee);
    dee.held = null;

    r.rejoin(dee);
    settle();
    for (const p of [ada, dee]) {
      expect(tally(only(p.board))).toEqual({ Pizza: ["Dee"], Tacos: [] });
    }
    expect(only(dee.board).choice).toBe(pizza);
    expect(dee.board.uncertainVotes).toEqual([]);
    expect(dee.notices).toEqual([]);
  });

  it.each(["tab1-higher", "tab2-higher"] as const)("keeps a sibling's newer choice when this tab never learned its ballot revision (rev map evicted, %s)", (order) => {
    const { r, ada, vote, pizza, tacos } = pizzaVote();
    // More voters than the server tracks revisions for: later voters join without a known baseline.
    for (let i = 0; i <= MAX_BOARD_WRITERS; i++) {
      const v = r.arrive(`V${i}`, `v${i}`);
      v.board.castVote(vote.id, pizza);
      settle();
      vi.advanceTimersByTime(2_000);
      r.drop(v);
    }
    vi.advanceTimersByTime(RESUME_GRACE_MS + 1);
    r.sweep();

    const tab1 = r.arrive("Dee", "dee");
    const tab2 = r.arrive("Dee", "dee");
    const stagingOf = (b: Board) => (b as unknown as { staging: Y.Doc }).staging;
    stagingOf(tab1.board).clientID = order === "tab1-higher" ? 200_000 : 100_000;
    stagingOf(tab2.board).clientID = order === "tab1-higher" ? 100_000 : 200_000;
    expect(tab1.board.addItem("Bring napkins")).toBeNull();
    settle();

    // Tab1's Pizza is lost in a drop; Tab2 picks Tacos meanwhile.
    r.hold(tab1);
    tab1.board.castVote(vote.id, pizza);
    settle();
    r.drop(tab1);
    tab1.held = null;
    tab2.board.castVote(vote.id, tacos);
    settle();

    r.rejoin(tab1);
    settle();
    const dee = (b: Board) => only(b).options.find((o) => o.voters.includes("Dee"))?.text;
    for (const p of [ada, tab1, tab2]) expect(dee(p.board)).toBe("Tacos");
    expect(tab1.notices).toEqual(["Your vote counts for “Tacos”. Your earlier change couldn't be confirmed."]);
  });

  it("refuses an offline vote on a vote that closed meanwhile, and says so", () => {
    const { r, ada, ben, cy, vote, tacos } = pizzaVote();
    r.drop(cy);
    cy.board.castVote(vote.id, tacos);
    ben.board.closeVote(vote.id);
    settle();
    r.rejoin(cy);
    settle();
    for (const p of [ada, ben, cy]) expect(only(p.board)).toMatchObject({ closed: true, closedBy: "Ben", total: 0 });
    expect(cy.notices).toEqual(["Couldn't share your vote. That vote has closed."]);
  });

  it("refuses a vote that reaches the server after the vote closed, and keeps the voter's other edits", () => {
    const { r, ada, ben, cy, vote, tacos } = pizzaVote();
    cy.board.addItem("Bring snacks");
    ada.board.startVote("Which game next?", ["Chess", "Go"]);
    settle();
    const game = ada.board.content.votes[0]!;
    r.hold(cy);
    cy.board.castVote(vote.id, tacos);
    cy.board.castVote(game.id, option(game, "Go"));
    cy.board.setDone(cy.board.content.items[0]!.id, true);
    settle();
    ben.board.closeVote(vote.id);
    settle();
    r.release(cy);
    settle();
    for (const p of [ada, ben, cy]) {
      const [latest, first] = p.board.content.votes;
      expect(first).toMatchObject({ closed: true, total: 0 });
      // A vote change goes alone, so the refused one takes nothing else with it.
      expect(tally(latest!)).toEqual({ Chess: [], Go: ["Cy"] });
      expect(p.board.content.items[0]!.done).toBe(true);
    }
    expect(cy.notices).toEqual(["Couldn't share your vote. That vote has closed."]);
  });
});

describe("closing and removing", () => {
  it("lets the starter or the host close a vote, and nobody vote on it afterwards", () => {
    const { ada, ben, cy, vote, pizza } = pizzaVote();
    cy.board.castVote(vote.id, pizza);
    settle();
    expect(cy.board.closeVote(vote.id)).toBe("not_yours");
    expect(ben.board.closeVote(vote.id)).toBeNull();
    settle();
    for (const p of [ada, ben, cy]) expect(only(p.board)).toMatchObject({ closed: true, closedBy: "Ben", total: 1, choice: p === cy ? pizza : null });
    expect(ada.board.castVote(vote.id, pizza)).toBe("vote_closed");
    expect(cy.board.castVote(vote.id, null)).toBe("vote_closed");
    // The host closes anyone's.
    ben.board.startVote("Which game next?", ["Chess", "Go"]);
    settle();
    expect(ada.board.closeVote(ada.board.content.votes[0]!.id)).toBeNull();
    settle();
    expect(ben.board.content.votes[0]).toMatchObject({ closed: true, closedBy: "Ada" });
  });

  it("lets anyone remove a closed vote, and only the starter or the host remove an open one", () => {
    const { ada, ben, cy, vote } = pizzaVote();
    expect(cy.board.removeVote(vote.id)).toBe("not_yours");
    expect(cy.board.content.votes).toHaveLength(1);
    ben.board.closeVote(vote.id);
    settle();
    expect(cy.board.removeVote(vote.id)).toBeNull();
    settle();
    for (const p of [ada, ben, cy]) expect(p.board.content.votes).toEqual([]);
    cy.board.startVote("Which game next?", ["Chess", "Go"]);
    settle();
    expect(ada.board.removeVote(ada.board.content.votes[0]!.id)).toBeNull();
    settle();
    expect(cy.board.content.votes).toEqual([]);
  });

  it("refuses a vote on a vote that was removed, and reports it with a notice", () => {
    const { r, ada, ben, cy, vote, pizza } = pizzaVote();
    r.drop(cy);
    ben.board.removeVote(vote.id);
    settle();
    cy.board.castVote(vote.id, pizza);
    r.rejoin(cy);
    settle();
    expect(cy.board.content.votes).toEqual([]);
    expect(cy.notices).toEqual(["Couldn't share your vote. That vote was removed."]);
    expect(cy.board.castVote(vote.id, pizza)).toBe("vote_gone");
    void ada;
  });

  it("reports a notice when an in-flight ballot arrives after the vote was removed", () => {
    const { r, ben, cy, vote, pizza } = pizzaVote();
    r.hold(cy);
    cy.board.castVote(vote.id, pizza);
    settle();
    ben.board.removeVote(vote.id);
    settle();
    r.release(cy);
    settle();
    expect(cy.board.content.votes).toEqual([]);
    expect(cy.notices).toEqual(["Couldn't share your vote. That vote was removed."]);
  });
});

describe("votes in the export", () => {
  it("lists each vote with its counts, voters and result, escaped like checklist items", () => {
    const { ada, ben, cy, vote, pizza, tacos } = pizzaVote();
    ada.board.castVote(vote.id, pizza);
    cy.board.castVote(vote.id, pizza);
    ben.board.castVote(vote.id, tacos);
    settle();
    ben.board.closeVote(vote.id);
    cy.board.startVote("Best *game* <ever>? see www.example.com", ["Go [9x9]", "Chess_960"]);
    settle();
    const md = boardMarkdown("Board", { ...ada.board.content, items: [{ id: "1", text: "Book", done: false, doneBy: null, by: "Ada" }] });
    expect(md).toBe([
      "# Board",
      "",
      "- [ ] Book",
      "",
      "## Votes",
      "",
      "### ` Best *game* <ever>? see www.example.com `",
      "",
      "Open. Started by Cy.",
      "",
      "- Go \\[9x9\\]: 0 votes",
      "- Chess\\_960: 0 votes",
      "",
      "### Pizza or tacos?",
      "",
      "Closed by Ben. Started by Ben.",
      "",
      "- Pizza: 2 votes (Ada, Cy)",
      "- Tacos: 1 vote (Ben)",
      "",
      "Result: Pizza.",
      "",
      "## Notes",
      "",
    ].join("\n"));
  });

  it("reports a tie, and no result when nobody voted", () => {
    const vote: BoardVote = {
      id: "v", question: "Q?", by: "Ada", mine: false, closed: true, closedBy: "Ada", choice: null, total: 2,
      options: [{ id: "a", text: "A", voters: ["Ben"] }, { id: "b", text: "B", voters: ["Cy"] }],
    };
    expect(leaders(vote).map((o) => o.text)).toEqual(["A", "B"]);
    expect(boardMarkdown("T", { items: [], notes: "", votes: [vote] })).toContain("Tie: A, B.");
    const none = { ...vote, total: 0, options: vote.options.map((o) => ({ ...o, voters: [] })) };
    expect(leaders(none)).toEqual([]);
    expect(boardMarkdown("T", { items: [], notes: "", votes: [none] })).toContain("Result: no votes.");
  });

  it("leaves the export as it was on a board without votes", () => {
    const r = room();
    const ada = r.arrive("Ada");
    expect(boardMarkdown("T", ada.board.content)).toBe("# T\n\n## Notes\n");
    expect(MAX_BOARD_ITEMS).toBeGreaterThan(0);
  });
});
