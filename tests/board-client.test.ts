import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Rooms, type Effect } from "../src/server/rooms.ts";
import { BOARD_BURST, MAX_BOARD_ITEMS, MAX_BOARD_UPDATE_BYTES, MAX_ITEM_TEXT, MAX_NOTES, fromBase64, toBase64 } from "../src/shared/board.ts";
import type { BoardReply, BoardUpdate, MemberState, RoomId, ServerMessage } from "../src/shared/protocol.ts";
import { BOARD_FLUSH_MS, MAX_BOARD_PENDING_BYTES, Board, boardMarkdown, mapIndex, type NotesChange } from "../src/web/rtc/board.ts";

const ROOM = "AAAAAAAAAAAAAAAAAAAAAA" as RoomId;
const state: MemberState = { muted: false, hasMic: true, share: null };

/** Friends with real Boards, talking to a real Rooms server. */
function room(now = Date.now) {
  const rooms = new Rooms({ now });
  const people = new Map<string, Person>();
  let conns = 0;
  const errors: ServerMessage[] = [];

  interface Person {
    name: string;
    conn: string;
    resume: string | null;
    board: Board;
    sent: BoardUpdate[];
    notices: string[];
    heldReplies: BoardReply[] | null;
    remoteChanges: number;
  }

  const deliver = (effects: Effect[]) => {
    for (const e of effects) {
      if (e.kind !== "send") continue;
      const to = [...people.values()].find((p) => p.conn === e.to);
      if (e.msg.t === "board") to?.board.receive(e.msg.update);
      if (e.msg.t === "board-reply") {
        if (e.msg.code !== "ok") errors.push(e.msg);
        if (to?.heldReplies) to.heldReplies.push(e.msg);
        else to?.board.reply(e.msg);
      }
      if (e.msg.t === "error") errors.push(e.msg);
    }
  };

  const join = (p: Person) => {
    p.conn = `c${++conns}`;
    const r = rooms.join(p.conn, ROOM, p.name, state, p.resume, p.resume !== null);
    const joined = r.effects.find((e) => e.kind === "send" && e.to === p.conn && e.msg.t === "joined");
    if (joined?.kind !== "send" || joined.msg.t !== "joined") throw new Error("join failed");
    p.resume = joined.msg.resume;
    deliver(r.effects.filter((e) => e !== joined));
    p.board.joined(joined.msg.board, joined.msg.boardEpoch);
  };

  return {
    rooms,
    errors,
    arrive(name: string): Person {
      const p: Person = {
        name, conn: "", resume: null, sent: [], notices: [], heldReplies: null, remoteChanges: 0,
        board: new Board({
          send: (update) => {
            p.sent.push(update);
            deliver(rooms.board(p.conn, update));
          },
          changed: (remote) => { if (remote) p.remoteChanges++; },
          notice: (message) => { p.notices.push(message); },
          name: () => p.name,
        }),
      };
      people.set(name, p);
      join(p);
      return p;
    },
    /** The socket drops; the server notices. */
    drop(p: Person) {
      p.board.offline();
      deliver(rooms.leave(p.conn));
    },
    rejoin: join,
  };
}

const settle = () => vi.advanceTimersByTime(BOARD_FLUSH_MS * 3);
const texts = (b: Board) => b.content.items.map((i) => i.text);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("Board sync", () => {
  it("batches typing into one update every 100 ms", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    for (const text of ["h", "he", "hel", "hell", "hello"]) ada.board.editNotes(text);
    expect(ada.sent).toHaveLength(0);
    vi.advanceTimersByTime(BOARD_FLUSH_MS);
    expect(ada.sent).toHaveLength(1);
    expect(bo.board.content.notes).toBe("hello");
  });

  it("shows friends' items, ticks with who ticked them, edits and removals", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.board.addItem("Book the table");
    ada.board.addItem("Bring snacks");
    settle();
    expect(bo.board.content.items).toEqual([
      { id: expect.any(String), text: "Book the table", done: false, doneBy: null, by: "Ada" },
      { id: expect.any(String), text: "Bring snacks", done: false, doneBy: null, by: "Ada" },
    ]);
    const [table, snacks] = bo.board.content.items;
    bo.board.setDone(table!.id, true);
    bo.board.setItemText(snacks!.id, "Bring crisps");
    settle();
    expect(ada.board.content.items.map((i) => [i.text, i.done, i.doneBy])).toEqual([["Book the table", true, "Bo"], ["Bring crisps", false, null]]);
    ada.board.setDone(table!.id, false);
    ada.board.remove(snacks!.id);
    settle();
    expect(bo.board.content.items.map((i) => [i.text, i.done, i.doneBy])).toEqual([["Book the table", false, null]]);
    expect(bo.remoteChanges).toBeGreaterThan(0);
  });

  it("reorders items, and two people moving at once never duplicate one", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    for (const t of ["one", "two", "three", "four"]) ada.board.addItem(t);
    settle();
    const id = (t: string) => ada.board.content.items.find((i) => i.text === t)!.id;
    ada.board.move(id("three"), -1);
    ada.board.move(id("one"), 1);
    settle();
    expect(texts(bo.board)).toEqual(["three", "one", "two", "four"]);
    // Both move "four" before anyone hears of the other's move.
    r.drop(bo);
    ada.board.move(id("four"), -1);
    bo.board.move(id("four"), -1);
    bo.board.move(id("four"), -1);
    settle();
    r.rejoin(bo);
    settle();
    expect(texts(ada.board)).toEqual(texts(bo.board));
    expect(texts(ada.board).sort()).toEqual(["four", "one", "three", "two"]);
  });

  it("moves between tied positions without undoing a concurrent move on another row", () => {
    const r = room();
    const host = r.arrive("Host");
    const seed = new Y.Doc();
    seed.getArray("items").push([1, 2, 2, 3, 4].map((pos, i) => {
      const map = new Y.Map();
      const id = `item-${i}`;
      for (const [field, value] of Object.entries({ id, text: id, done: false, doneBy: null, by: "Host", pos })) map.set(field, value);
      return map;
    }));
    r.rooms.board(host.conn, { t: "board", seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    r.drop(bo);
    ada.board.move("item-0", 1);
    bo.board.move("item-4", -1);
    settle();
    r.rejoin(bo);
    settle();
    const expected = ["item-1", "item-0", "item-2", "item-4", "item-3"];
    expect(texts(ada.board)).toEqual(expected);
    expect(texts(bo.board)).toEqual(expected);
  });

  it("merges two people typing in the notes at the same time", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.board.editNotes("shared start\n");
    settle();
    ada.board.editNotes("ADA shared start\n");
    bo.board.editNotes("shared start\nBO");
    settle();
    expect(ada.board.content.notes).toBe("ADA shared start\nBO");
    expect(bo.board.content.notes).toBe(ada.board.content.notes);
  });

  it("tells a listener what a friend changed in the notes, with the text before and after", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.board.editNotes("hello world");
    settle();
    const changes: NotesChange[] = [];
    bo.board.onRemoteNotes((c) => changes.push(c));
    ada.board.editNotes("hello brave world");
    settle();
    expect(changes).toEqual([{ before: "hello world", after: "hello brave world", delta: [{ retain: 6 }, { insert: "brave " }] }]);
    expect(mapIndex(11, changes[0]!.delta)).toBe(17);
  });

  it("merges edits made offline both ways after a rejoin to the same room", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.board.addItem("from before");
    settle();
    r.drop(ada);
    ada.board.editNotes("written offline");
    ada.board.setDone(ada.board.content.items[0]!.id, true);
    bo.board.addItem("added while Ada was away");
    settle();
    expect(bo.board.content.notes).toBe("");
    r.rejoin(ada);
    settle();
    for (const b of [ada.board, bo.board]) {
      expect(b.content.notes).toBe("written offline");
      expect(b.content.items.map((i) => [i.text, i.done])).toEqual([["from before", true], ["added while Ada was away", false]]);
    }
    expect(r.errors).toEqual([]);
  });

  it("drops a board left behind when the room empties and starts again at the invite", () => {
    const r = room();
    const ada = r.arrive("Ada");
    ada.board.addItem("old room");
    settle();
    r.drop(ada);
    ada.board.editNotes("typed into a room that's gone");
    const bo = r.arrive("Bo");
    bo.board.addItem("new room");
    settle();
    r.rejoin(ada);
    settle();
    expect(texts(ada.board)).toEqual(["new room"]);
    expect(ada.board.content.notes).toBe("");
    expect(texts(bo.board)).toEqual(["new room"]);
    expect(bo.board.content.notes).toBe("");
  });

  it("sends a big paste in pieces the server accepts", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    const paste = "漢字かな交じり🙂".repeat(Math.floor(MAX_NOTES / 9));
    expect(ada.board.editNotes(paste)).toBeNull();
    settle();
    expect(ada.sent.length).toBeGreaterThan(1);
    for (const { update } of ada.sent) expect(fromBase64(update)!.byteLength).toBeLessThanOrEqual(MAX_BOARD_UPDATE_BYTES);
    expect(r.errors).toEqual([]);
    expect(bo.board.content.notes).toBe(paste);
  });

  it("sends a big paste made offline in pieces after the rejoin", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    r.drop(ada);
    const paste = "漢字かな交じり".repeat(2500);
    ada.board.editNotes(paste);
    r.rejoin(ada);
    settle();
    expect(r.errors).toEqual([]);
    expect(bo.board.content.notes).toBe(paste);
  });

  it("clears fragmented notes in updates that fit on the wire", () => {
    const r = room();
    const host = r.arrive("Host");
    const seed = new Y.Doc();
    const notes = seed.getText("notes");
    const parts: Uint8Array[] = [];
    seed.on("update", (update: Uint8Array) => parts.push(update));
    for (let i = 0; i < 2400; i++) {
      // Each character has a different author, so the clear needs thousands of delete ranges.
      seed.clientID = 0xf0000000 + i;
      notes.insert(i, "x");
    }
    for (let i = 0; i < parts.length; i += 100) {
      r.rooms.board(host.conn, { t: "board", seq: i + 1, update: toBase64(Y.mergeUpdates(parts.slice(i, i + 100))) });
    }
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    expect(ada.board.content.notes).toBe("x".repeat(2400));
    expect(ada.board.editNotes("")).toBeNull();
    settle();
    expect(ada.sent.length).toBeGreaterThan(1);
    for (const { update } of ada.sent) expect(fromBase64(update)!.byteLength).toBeLessThanOrEqual(MAX_BOARD_UPDATE_BYTES);
    expect(r.errors).toEqual([]);
    expect(ada.board.content.notes).toBe("");
    expect(bo.board.content.notes).toBe("");
  });

  it("retries the refused batch in order until both tabs and the server converge", () => {
    let serverTime = 0;
    const r = room(() => serverTime);
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    for (let seq = 100; seq < 100 + BOARD_BURST; seq++) {
      r.rooms.board(ada.conn, { t: "board", seq, update: "AAA=" });
    }

    ada.board.editNotes("First");
    vi.advanceTimersByTime(BOARD_FLUSH_MS);
    expect(r.errors).toEqual([{ t: "board-reply", seq: ada.sent[0]?.seq, code: "board_slow_down" }]);
    expect(ada.board.pending).toBe(true);
    ada.board.editNotes("First, then second");
    expect(bo.board.content.notes).toBe("");
    expect(ada.sent).toHaveLength(1);

    serverTime += 200;
    settle();
    const server = r.arrive("Server snapshot");
    for (const board of [ada.board, bo.board, server.board]) expect(board.content).toEqual({ notes: "First, then second", items: [] });
    expect(ada.sent[1]).toEqual(ada.sent[0]);
    expect(ada.sent[2]?.seq).toBeGreaterThan(ada.sent[0]!.seq);
    expect(ada.board.pending).toBe(false);
  });

  it("resyncs after a full-board refusal and keeps a later independent removal", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    const seed = "x".repeat(MAX_NOTES - 1000);
    ada.board.editNotes(seed);
    ada.board.addItem("Already shared");
    settle();
    const id = ada.board.content.items[0]!.id;

    r.drop(ada);
    ada.board.editNotes(seed + "a".repeat(1000));
    const authoritative = seed + "b".repeat(1000);
    bo.board.editNotes(authoritative);
    settle();
    ada.heldReplies = [];
    r.rejoin(ada);
    expect(ada.heldReplies).toEqual([expect.objectContaining({ code: "board_full" })]);
    ada.board.remove(id);
    ada.board.addItem("Depends on the refused range");
    const reply = ada.heldReplies[0]!;
    ada.heldReplies = null;
    ada.board.reply(reply);
    settle();

    expect(ada.board.content).toEqual({ notes: authoritative, items: [] });
    expect(bo.board.content).toEqual(ada.board.content);
    expect(ada.notices).toEqual(["Couldn't share your notes edit and 1 other board change. Notes hold up to 20,000 characters."]);
    ada.board.addItem("Works after resync");
    settle();
    expect(texts(bo.board)).toEqual(["Works after resync"]);
    expect(r.arrive("Server snapshot").board.content).toEqual(ada.board.content);
  });

  it("does not resend acknowledged deletions, and replays a deletion whose reply was lost", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.board.addItem("To remove");
    settle();
    ada.heldReplies = [];
    ada.board.remove(ada.board.content.items[0]!.id);
    settle();
    expect(texts(bo.board)).toEqual([]);
    const deletion = ada.sent.at(-1);
    expect(deletion).toBeDefined();
    r.drop(ada);
    ada.board.addItem("Added after the drop");
    ada.heldReplies = null;
    const sentBeforeRejoin = ada.sent.length;
    r.rejoin(ada);
    settle();
    expect(ada.sent.slice(sentBeforeRejoin)[0]).toEqual(deletion);
    expect(texts(bo.board)).toEqual(["Added after the drop"]);
    r.drop(ada);
    const sentAfterAck = ada.sent.length;
    r.rejoin(ada);
    settle();
    expect(ada.sent).toHaveLength(sentAfterAck);
    expect(r.arrive("Server snapshot").board.content).toEqual(ada.board.content);
  });

  it("keeps queued bytes bounded without changing the note when an edit cannot be queued", () => {
    const r = room();
    const ada = r.arrive("Ada");
    r.arrive("Bo");
    r.drop(ada);
    const limit = Math.ceil(MAX_BOARD_PENDING_BYTES / (4000 * 3));
    let refusal = null;
    for (let i = 0; i <= limit && !refusal; i++) {
      const before = ada.board.content.notes;
      const next = (i % 2 === 0 ? "漢" : "語").repeat(4000);
      refusal = ada.board.editNotes(next);
      expect(ada.board.content.notes).toBe(refusal ? before : next);
    }
    expect(refusal).toBe("sync_pending");
    expect(ada.board.pending).toBe(true);
  });

  it("holds updates back instead of going over the server's rate limit", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    for (let i = 0; i < 80; i++) {
      ada.board.editNotes(`${ada.board.content.notes}x`);
      vi.advanceTimersByTime(BOARD_FLUSH_MS);
    }
    vi.advanceTimersByTime(5000);
    expect(r.errors).toEqual([]);
    expect(bo.board.content.notes).toBe("x".repeat(80));
  });
});

describe("Board limits", () => {
  it("refuses empty items, overlong items and a full checklist", () => {
    const r = room();
    const ada = r.arrive("Ada");
    expect(ada.board.addItem("   ")).toBe("empty");
    expect(ada.board.addItem("x".repeat(MAX_ITEM_TEXT + 1))).toBe("item_too_long");
    for (let i = 0; i < MAX_BOARD_ITEMS; i++) expect(ada.board.addItem(`item ${i}`)).toBeNull();
    expect(ada.board.addItem("one more")).toBe("too_many_items");
    expect(ada.board.content.items).toHaveLength(MAX_BOARD_ITEMS);
    expect(ada.board.setItemText(ada.board.content.items[0]!.id, "y".repeat(MAX_ITEM_TEXT + 1))).toBe("item_too_long");
  });

  it("refuses notes that grow past the limit, but lets long notes shrink", () => {
    const r = room();
    const ada = r.arrive("Ada");
    expect(ada.board.editNotes("x".repeat(MAX_NOTES + 1))).toBe("notes_too_long");
    expect(ada.board.content.notes).toBe("");
    expect(ada.board.editNotes("x".repeat(MAX_NOTES))).toBeNull();
    expect(ada.board.content.notes).toHaveLength(MAX_NOTES);
  });

  it("keeps items to one line", () => {
    const r = room();
    const ada = r.arrive("Ada");
    ada.board.addItem("two\nlines");
    expect(texts(ada.board)).toEqual(["two lines"]);
  });
});

describe("mapIndex", () => {
  it("keeps a caret before a change, shifts it after one, and clamps it inside a deletion", () => {
    expect(mapIndex(3, [{ retain: 5 }, { insert: "abc" }])).toBe(3);
    expect(mapIndex(5, [{ retain: 5 }, { insert: "abc" }])).toBe(5);
    expect(mapIndex(8, [{ retain: 5 }, { insert: "abc" }])).toBe(11);
    expect(mapIndex(8, [{ retain: 2 }, { delete: 3 }])).toBe(5);
    expect(mapIndex(3, [{ retain: 2 }, { delete: 3 }])).toBe(2);
    expect(mapIndex(9, [{ delete: 2 }, { retain: 3 }, { insert: "zz" }])).toBe(9);
  });
});

describe("boardMarkdown", () => {
  it("writes a title, the checklist with who ticked what, then the notes", () => {
    const md = boardMarkdown("Board for Friday games, 2026-12-06", {
      items: [
        { id: "1", text: "Book the table", done: true, doneBy: "Ada", by: "Bo" },
        { id: "2", text: "Bring snacks", done: false, doneBy: null, by: "Ada" },
      ],
      notes: "Meet at 8.\nBring cards.\n\n",
    });
    expect(md).toBe([
      "# Board for Friday games, 2026-12-06",
      "",
      "- [x] Book the table (ticked by Ada)",
      "- [ ] Bring snacks",
      "",
      "## Notes",
      "",
      "Meet at 8.",
      "Bring cards.",
      "",
      "",
    ].join("\n"));
  });

  it("keeps the notes heading when the board is empty", () => {
    expect(boardMarkdown("Board", { items: [], notes: "" })).toBe("# Board\n\n## Notes\n");
  });

  it("preserves trailing Markdown whitespace in the notes", () => {
    const notes = "Hard break  \n\n";
    expect(boardMarkdown("Board", { items: [], notes })).toBe(`# Board\n\n## Notes\n\n${notes}`);
  });

  it("exports checklist fields as plain text and keeps Markdown in notes", () => {
    expect(boardMarkdown("Board for #games", {
      items: [{ id: "1", text: "*Bring* [cards](url)\n<script>", done: true, doneBy: "_Ada_", by: "Bo" }],
      notes: "**Meet at eight**",
    })).toBe(String.raw`# Board for \#games

- [x] \*Bring\* \[cards\]\(url\) \<script\> (ticked by \_Ada\_)

## Notes

**Meet at eight**
`);
  });
});
