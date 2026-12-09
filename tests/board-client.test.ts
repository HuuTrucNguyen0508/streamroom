import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Rooms, type Effect } from "../src/server/rooms.ts";
import { BOARD_COMPACT_POSITION, BOARD_PROTOCOL_VERSION, BOARD_SPLIT_TIMEOUT_MS, MAX_BOARD_ITEMS, MAX_BOARD_NEW_CLIENTS, MAX_BOARD_OWNERS, MAX_BOARD_UPDATE_BYTES, MAX_BOARD_UPDATE_DELETE_RANGES, MAX_BOARD_UPDATE_STRUCTS, MAX_BOARD_WRITERS, MAX_ITEM_TEXT, MAX_NOTES, fromBase64, toBase64 } from "../src/shared/board.ts";
import { RESUME_GRACE_MS, type BoardReply, type BoardUpdate, type MemberState, type RoomId, type ServerMessage } from "../src/shared/protocol.ts";
import { BOARD_ACK_MS, BOARD_FLUSH_MS, BOARD_SAVING_MS, MAX_BOARD_PENDING_BYTES, REFUSALS, Board, boardMarkdown, compositionSplice, mapIndex, mapSplice, type NotesChange } from "../src/web/rtc/board.ts";

const ROOM = "AAAAAAAAAAAAAAAAAAAAAA" as RoomId;
const state: MemberState = { muted: false, hasMic: true, share: null };

/** Friends with real Boards, talking to a real Rooms server. */
function room(now = Date.now) {
  const rooms = new Rooms({
    now, maxMembers: 6,
    boards: { keeps: () => true, restore: () => null, keep: () => {}, clear: () => {} },
  });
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
    heldUpdates: BoardUpdate[] | null;
    remoteChanges: number;
  }

  const deliver = (effects: Effect[]) => {
    for (const e of effects) {
      if (e.kind !== "send") continue;
      const to = [...people.values()].find((p) => p.conn === e.to);
      if (e.msg.t === "board") to?.board.receive(e.msg.update);
      if (e.msg.t === "board-snapshot") to?.board.receiveSnapshot(e.msg);
      if (e.msg.t === "board-reply") {
        if (e.msg.code !== "ok" && e.msg.code !== "board_stale") errors.push(e.msg);
        if (to?.heldReplies) to.heldReplies.push(e.msg);
        else to?.board.reply(e.msg);
      }
      if (e.msg.t === "error") errors.push(e.msg);
    }
  };

  const join = (p: Person) => {
    p.conn = `c${++conns}`;
    const r = rooms.join(p.conn, ROOM, p.name, state, p.resume, p.resume !== null, p.board.writerId, undefined, BOARD_PROTOCOL_VERSION, true);
    const joined = r.effects.find((e) => e.kind === "send" && e.to === p.conn && e.msg.t === "joined");
    if (joined?.kind !== "send" || joined.msg.t !== "joined") throw new Error("join failed");
    p.resume = joined.msg.resume;
    deliver(r.effects.filter((e) => e !== joined));
    p.board.joined(joined.msg.boardEpoch, {
      board: joined.msg.board, generation: joined.msg.boardGeneration, settled: joined.msg.boardSettled,
      splitStaging: joined.msg.boardSplitStaging === true,
      ...(joined.msg.boardCleared !== undefined ? { cleared: joined.msg.boardCleared } : {}),
      ...(joined.msg.boardBallotRev !== undefined ? { ballotRev: joined.msg.boardBallotRev } : {}),
    });
  };

  return {
    rooms,
    errors,
    arrive(name: string, resume: string | null = null): Person {
      const p: Person = {
        name, conn: "", resume, sent: [], notices: [], heldReplies: null, heldUpdates: null, remoteChanges: 0,
        board: new Board({
          send: (update) => {
            p.sent.push(update);
            if (p.heldUpdates) p.heldUpdates.push(update);
            else deliver(rooms.board(p.conn, update));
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
    clear: (p: Person) => deliver(rooms.clearBoard(p.conn)),
    deliverUpdate: (p: Person, update: BoardUpdate) => deliver(rooms.board(p.conn, update)),
  };
}

const settle = () => vi.advanceTimersByTime(BOARD_FLUSH_MS * 3);
const texts = (b: Board) => b.content.items.map((i) => i.text);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("Board sync", () => {
  it("drops pre-clear edits both live and on reconnect", () => {
    const r = room();
    const host = r.arrive("Ada");
    const online = r.arrive("Bo");
    const offline = r.arrive("Cat");
    host.board.editNotes("Before clear");
    settle();

    r.drop(offline);
    offline.board.addItem("Offline item");
    online.board.addItem("Queued item");
    r.clear(host);
    settle();
    r.rejoin(offline);
    settle();

    for (const person of [host, online, offline]) {
      expect(person.board.content).toEqual({ notes: "", items: [], votes: [] });
      expect(person.board.unsent).toBe(false);
    }
    offline.board.addItem("After clear");
    settle();
    expect(texts(host.board)).toEqual(["After clear"]);
  });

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
    r.rooms.board(host.conn, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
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

  it("sends a big paste as one update the server accepts", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    const paste = "漢字かな交じり🙂".repeat(Math.floor(MAX_NOTES / 9));
    expect(ada.board.editNotes(paste)).toBeNull();
    settle();
    expect(ada.sent).toHaveLength(1);
    for (const { update } of ada.sent) expect(fromBase64(update)!.byteLength).toBeLessThanOrEqual(MAX_BOARD_UPDATE_BYTES);
    expect(r.errors).toEqual([]);
    expect(bo.board.content.notes).toBe(paste);
  });

  it("sends a big paste made offline after the rejoin", () => {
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

  it("clears fragmented notes in one update that fits on the wire", () => {
    let serverTime = 0;
    const r = room(() => serverTime);
    const host = r.arrive("Host");
    const seed = new Y.Doc();
    const notes = seed.getText("notes");
    const parts: Uint8Array[] = [];
    seed.on("update", (update: Uint8Array) => parts.push(update));
    const count = MAX_BOARD_OWNERS;
    for (let i = 0; i < count; i++) {
      // Each character has a different author, so the clear needs many delete ranges.
      seed.clientID = 0xf0000000 + i;
      notes.insert(i, "x");
    }
    let seq = 1;
    for (let i = 0; i < parts.length; i += MAX_BOARD_NEW_CLIENTS) {
      serverTime += 1000;
      r.rooms.board(host.conn, { t: "board", generation: 0, seq: seq++, update: toBase64(Y.mergeUpdates(parts.slice(i, i + MAX_BOARD_NEW_CLIENTS))) });
    }
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    expect(ada.board.content.notes).toBe("x".repeat(count));
    expect(ada.board.editNotes("")).toBeNull();
    settle();
    expect(ada.sent).toHaveLength(1);
    for (const { update } of ada.sent) expect(fromBase64(update)!.byteLength).toBeLessThanOrEqual(MAX_BOARD_UPDATE_BYTES);
    expect(r.errors).toEqual([]);
    expect(ada.board.content.notes).toBe("");
    expect(bo.board.content.notes).toBe("");
  });

  it("splits large offline queues of scattered note edits and checklist adds to stay under update caps", () => {
    let serverTime = 0;
    const r = room(() => serverTime);
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.board.editNotes("a".repeat(2000));
    settle();

    // Go offline and queue 400 scattered note inserts plus 60 checklist item adds (> MAX_BOARD_UPDATE_STRUCTS each).
    r.drop(bo);
    let cur = bo.board.content.notes;
    for (let i = 0; i < 400; i++) {
      const at = (i * 17) % (cur.length + 1);
      cur = `${cur.slice(0, at)}b${cur.slice(at)}`;
      expect(bo.board.editNotes(cur)).toBeNull();
    }
    for (let i = 0; i < 60; i++) expect(bo.board.addItem(`Task ${i}`)).toBeNull();

    bo.sent.length = 0;
    r.rejoin(bo);
    for (let i = 0; i < 30 && bo.board.unsent; i++) {
      serverTime += 5_000;
      settle();
    }
    expect(r.errors).toEqual([]);
    expect(bo.board.unsent).toBe(false);
    expect(bo.sent.length).toBeGreaterThan(2);
    for (const { update } of bo.sent) {
      const decoded = Y.decodeUpdate(fromBase64(update)!);
      let ranges = 0;
      for (const list of decoded.ds.clients.values()) ranges += list.length;
      expect(decoded.structs.length).toBeLessThanOrEqual(MAX_BOARD_UPDATE_STRUCTS);
      expect(ranges).toBeLessThanOrEqual(MAX_BOARD_UPDATE_DELETE_RANGES);
    }
    expect(ada.board.content.notes).toBe(cur);
    expect(ada.board.content.items).toHaveLength(60);
  });

  it("retries the refused batch in order until both tabs and the server converge", () => {
    let serverTime = 0;
    const r = room(() => serverTime);
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    for (let i = 0; i < 30; i++) {
      ada.board.editNotes("x".repeat(i + 1));
      vi.advanceTimersByTime(BOARD_FLUSH_MS);
    }
    ada.sent.length = 0;

    ada.board.editNotes("First");
    vi.advanceTimersByTime(BOARD_FLUSH_MS);
    expect(r.errors).toEqual([{ t: "board-reply", seq: ada.sent[0]?.seq, code: "board_slow_down" }]);
    expect(ada.board.pending).toBe(true);
    ada.board.editNotes("First, then second");
    expect(bo.board.content.notes).toBe("x".repeat(30));
    expect(ada.sent).toHaveLength(1);

    serverTime += 200;
    settle();
    const server = r.arrive("Server snapshot");
    for (const board of [ada.board, bo.board, server.board]) expect(board.content).toEqual({ notes: "First, then second", items: [], votes: [] });
    expect(ada.sent[1]).toEqual(ada.sent[0]);
    expect(ada.sent[2]?.seq).toBeGreaterThan(ada.sent[0]!.seq);
    expect(ada.board.pending).toBe(false);
  });

  it("keeps checklist edits made while a notes refusal is in flight", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    const seed = "x".repeat(MAX_NOTES - 1000);
    ada.board.editNotes(seed);
    ada.board.addItem("Already shared");
    ada.board.addItem("To tick");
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
    ada.board.setDone(ada.board.content.items[0]!.id, true);
    ada.board.addItem("Added during refusal");
    const reply = ada.heldReplies[0]!;
    ada.heldReplies = null;
    ada.board.reply(reply);
    settle();

    expect(ada.board.content.notes).toBe(authoritative);
    expect(ada.board.content.items.map(({ text, done }) => [text, done])).toEqual([["To tick", true], ["Added during refusal", false]]);
    expect(ada.board.refusedNotes.map(({ text }) => text)).toEqual([seed + "a".repeat(1000)]);
    expect(bo.board.content).toEqual(ada.board.content);
    expect(ada.notices).toEqual(["Couldn't share your notes edit. Notes hold up to 20,000 characters."]);
    ada.board.addItem("Works after resync");
    settle();
    expect(texts(bo.board)).toEqual(["To tick", "Added during refusal", "Works after resync"]);
    expect(r.arrive("Server snapshot").board.content).toEqual(ada.board.content);
  });

  it("resends the same batch after a lost reply on a live socket", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.heldReplies = [];
    ada.board.editNotes("first");
    vi.advanceTimersByTime(BOARD_FLUSH_MS);
    expect(bo.board.content.notes).toBe("first");
    expect(ada.board.pending).toBe(false);
    ada.board.editNotes("first, then second");
    vi.advanceTimersByTime(BOARD_SAVING_MS);
    expect(ada.board.pending).toBe(true);
    expect(bo.board.content.notes).toBe("first");
    ada.heldReplies = null;
    vi.advanceTimersByTime(BOARD_ACK_MS);
    expect(ada.sent[1]).toEqual(ada.sent[0]);
    expect(ada.sent).toHaveLength(3);
    expect(bo.board.content.notes).toBe("first, then second");
    expect(bo.remoteChanges).toBe(2);
    expect(ada.board.pending).toBe(false);
  });

  it("saves the original tab's edit when a duplicate spends its copied resume token", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.heldUpdates = [];
    ada.board.addItem("Original tab");
    settle();
    expect(ada.heldUpdates[0]?.seq).toBe(1);
    ada.board.offline();

    const duplicate = r.arrive("Duplicate", ada.resume);
    duplicate.board.addItem("Duplicate tab");
    settle();
    expect(duplicate.sent[0]?.seq).toBe(1);
    expect(texts(bo.board)).toEqual(["Duplicate tab"]);

    ada.heldUpdates = null;
    r.rejoin(ada);
    settle();
    expect(texts(bo.board).sort()).toEqual(["Duplicate tab", "Original tab"]);
    expect(ada.board.pending).toBe(false);
  });

  it.each([false, true])("does not duplicate accepted notes after resume expiry and compaction (receipt evicted: %s)", (evict) => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.heldReplies = [];
    ada.board.editNotes("Ada's line\n");
    settle();
    expect(bo.board.content.notes).toBe("Ada's line\n");
    r.drop(ada);
    vi.advanceTimersByTime(RESUME_GRACE_MS + 1);

    if (evict) {
      for (let i = 0; i < MAX_BOARD_WRITERS; i++) {
        const conn = `other-${i}`;
        r.rooms.join(conn, ROOM, "Another tab", state, null);
        r.rooms.board(conn, { t: "board", generation: 0, seq: 1, update: "AAA=" });
        r.rooms.leave(conn, true);
      }
    }

    const seed = new Y.Doc();
    const row = new Y.Map();
    for (const [key, value] of Object.entries({
      id: "compact", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
    })) row.set(key, value);
    seed.getArray("items").push([row]);
    const seeder = r.arrive("Seed");
    r.deliverUpdate(seeder, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
    seed.destroy();

    ada.heldReplies = null;
    r.rejoin(ada);
    settle();
    expect(texts(ada.board)).toEqual(["Compact"]);
    expect(ada.board.content.notes).toBe("Ada's line\n");
    expect(bo.board.content.notes).toBe("Ada's line\n");
    expect(ada.board.refusedNotes).toEqual(evict ? [expect.objectContaining({ text: "Ada's line\n" })] : []);
    expect(ada.board.pending).toBe(false);
  });

  it("shares a tick when an offline add is refused at capacity", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    for (let i = 0; i < MAX_BOARD_ITEMS - 1; i++) bo.board.addItem(`row ${i}`);
    settle();
    const id = ada.board.content.items[0]!.id;

    r.drop(ada);
    expect(ada.board.addItem("Ada's row")).toBeNull();
    expect(ada.board.setDone(id, true)).toBeNull();
    expect(bo.board.addItem("Bo's row")).toBeNull();
    settle();
    r.rejoin(ada);
    settle();

    expect(r.errors).toMatchObject([{ code: "board_full" }]);
    expect(texts(bo.board)).toContain("Bo's row");
    expect(texts(bo.board)).not.toContain("Ada's row");
    expect(bo.board.content.items.find((item) => item.id === id)).toMatchObject({ done: true, doneBy: "Ada" });
    expect(ada.board.content).toEqual(bo.board.content);
  });

  it("keeps both refused notes drafts until each is dismissed", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    const seed = "x".repeat(MAX_NOTES - 1);
    for (const suffix of ["a", "z"]) {
      expect(bo.board.editNotes(seed)).toBeNull();
      settle();
      r.drop(ada);
      expect(ada.board.editNotes(seed + suffix)).toBeNull();
      expect(bo.board.editNotes(seed + "b")).toBeNull();
      settle();
      r.rejoin(ada);
      settle();
    }

    expect(r.errors).toMatchObject([{ code: "board_full" }, { code: "board_full" }]);
    expect(ada.board.refusedNotes).toEqual([
      expect.objectContaining({ text: seed + "a" }),
      expect.objectContaining({ text: seed + "z" }),
    ]);
    const [first, second] = ada.board.refusedNotes;
    ada.board.dismissRefusedNotes(first!.id);
    expect(ada.board.refusedNotes).toEqual([second]);
    ada.board.dismissRefusedNotes(second!.id);
    expect(ada.board.refusedNotes).toEqual([]);
    expect(bo.board.content.notes).toBe(seed + "b");
  });

  it("replaces a full note atomically after editing it offline", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    const original = "A".repeat(MAX_NOTES);
    const replacement = "漢".repeat(MAX_NOTES);
    ada.board.editNotes(original);
    settle();
    let partial = false;
    bo.board.onRemoteNotes(({ after }) => { partial ||= after !== original && after !== replacement; });
    r.drop(ada);
    expect(ada.board.editNotes(replacement)).toBeNull();
    r.rejoin(ada);
    settle();
    expect(partial).toBe(false);
    expect(ada.board.content.notes).toBe(replacement);
    expect(bo.board.content.notes).toBe(replacement);
    expect(r.arrive("Late arrival").board.content.notes).toBe(replacement);
  });

  it("admits a small encoded deletion with more than half of the offline queue free", () => {
    const r = room();
    const ada = r.arrive("Ada");
    r.arrive("Bo");
    r.drop(ada);
    for (let i = 0; i < 36; i++) {
      expect(ada.board.editNotes((i % 2 ? "字" : "音").repeat(4000))).toBeNull();
    }
    const full = ada.board.content.notes + "学".repeat(16_000);
    expect(ada.board.editNotes(full)).toBeNull();
    // About 480 kB of inserts are queued. Clearing the note only adds a delete set.
    expect(ada.board.editNotes("")).toBeNull();
    expect(ada.board.content.notes).toBe("");
  });

  it("compacts notes history at full visible size while two tabs have in-flight edits", () => {
    const r = room();
    const seeder = r.arrive("Seed");
    const seed = new Y.Doc();
    const notes = seed.getText("notes");
    let seq = 0;
    seed.on("update", (bytes: Uint8Array) => {
      vi.advanceTimersByTime(BOARD_FLUSH_MS * 10);
      r.deliverUpdate(seeder, { t: "board", generation: 0, seq: ++seq, update: toBase64(bytes) });
    });
    seed.transact(() => { notes.insert(0, "字".repeat(MAX_NOTES - 2)); });
    for (let i = 0; i < MAX_BOARD_ITEMS; i += 30) {
      const count = Math.min(30, MAX_BOARD_ITEMS - i);
      seed.transact(() => {
        seed.getArray("items").push(Array.from({ length: count }, (_, j) => {
          const row = new Y.Map();
          const idx = i + j;
          for (const [key, value] of Object.entries({
            id: String(idx), text: `${idx}`.padEnd(MAX_ITEM_TEXT, "行"), by: "Seed", done: false, doneBy: null, pos: "V",
          })) row.set(key, value);
          return row;
        }));
      });
    }
    let changes = 0;
    while (Y.encodeStateAsUpdate(seed).byteLength < 188 * 1024) {
      seed.transact(() => {
        for (let i = 0; i < 50; i++) {
          const index = changes++ * 2;
          notes.delete(index, 1);
          notes.insert(index, "音");
        }
      });
      if (changes >= 5000) throw new Error("could not seed near the compaction threshold");
    }
    const host = r.arrive("Host");
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");

    bo.board.setDone("0", true);
    settle();

    // Ada's batch was applied but she missed the reply. Bo's went out before compaction
    // and reaches the server after it. Only Bo's changes should be replayed.
    ada.heldReplies = [];
    ada.board.editNotes(`A${ada.board.content.notes}`);
    settle();
    expect(ada.heldReplies).toMatchObject([{ code: "ok" }]);
    bo.heldUpdates = [];
    bo.board.editNotes(`${bo.board.content.notes}B`);
    settle();
    const [old] = bo.heldUpdates;
    expect(old).toBeDefined();
    const first = old!.generation;
    for (let i = 0; i < 350 && bo.heldUpdates.length < 2; i++) {
      const current = host.board.content.notes;
      const at = (changes + i) * 2 + 1;
      expect(host.board.editNotes(current.slice(0, at) + "音" + current.slice(at + 1))).toBeNull();
      vi.advanceTimersByTime(BOARD_FLUSH_MS);
    }
    const rebased = bo.heldUpdates[1];
    expect(rebased?.generation).toBeGreaterThan(first);
    bo.heldUpdates = null;
    r.deliverUpdate(bo, old!);
    r.deliverUpdate(bo, rebased!);
    settle();
    const fresh = r.arrive("Server snapshot");
    for (const board of [ada.board, bo.board, fresh.board]) expect(board.content).toEqual(host.board.content);
    expect(fresh.board.content.notes).toMatch(/^A[音字]+B$/);
    expect(fresh.board.content.notes).toHaveLength(MAX_NOTES);
    expect(ada.notices).toEqual([]);
    expect(bo.notices).toEqual([]);
    expect(r.errors).toEqual([]);
  });

  it("keeps ordering keys short under repeated moves in one gap", () => {
    const r = room();
    const ada = r.arrive("Ada");
    for (const text of ["anchor", "one", "two", "three"]) ada.board.addItem(text);
    settle();
    for (let i = 0; i < 2000; i++) {
      const [, moving] = ada.board.content.items;
      expect(ada.board.move(moving!.id, 1)).toBeNull();
      vi.advanceTimersByTime(BOARD_FLUSH_MS);
    }
    const result = r.rooms.join("inspect", ROOM, "Inspect", state, null);
    const joined = result.effects.find((e) => e.kind === "send" && e.msg.t === "joined");
    if (joined?.kind !== "send" || joined.msg.t !== "joined") throw new Error("could not load board");
    const doc = new Y.Doc();
    Y.applyUpdate(doc, fromBase64(joined.msg.board)!);
    const keys = doc.getArray<Y.Map<unknown>>("items").toArray().map((row) => String(row.get("pos")));
    expect(Math.max(...keys.map((key) => key.length))).toBeLessThan(BOARD_COMPACT_POSITION);
    expect(joined.msg.boardGeneration).toBeGreaterThan(0);
    expect(texts(ada.board)).toEqual(["anchor", "one", "two", "three"]);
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

  it("keeps split notes edits atomic when the pending budget refuses a later piece", () => {
    let serverTime = 0;
    const r = room(() => serverTime);
    const seed = r.arrive("Seed");
    // Build > 2048 non-contiguous Yjs note fragments so clearing or replacing must split.
    const doc = new Y.Doc();
    let seq = 1;
    const count = 2600;
    for (let i = 0; i < count; i += 100) {
      let delta: Uint8Array | undefined;
      const capture = (u: Uint8Array) => { delta = u; };
      doc.on("update", capture);
      doc.transact(() => {
        const notes = doc.getText("notes");
        for (let j = 0; j < 100; j++) {
          notes.insert(notes.length, "ab");
          notes.delete(notes.length - 1, 1);
        }
      });
      doc.off("update", capture);
      serverTime += 1000;
      const fx = r.rooms.board(seed.conn, { t: "board", generation: 0, seq: seq++, update: toBase64(delta!) });
      expect(fx.some((e) => e.kind === "send" && e.to === seed.conn && e.msg.t === "board-reply" && e.msg.code === "ok")).toBe(true);
    }
    doc.destroy();

    const ada = r.arrive("Ada");
    const original = "a".repeat(count);
    expect(ada.board.content.notes).toBe(original);

    // Go offline and fill Ada's queue close to MAX_BOARD_PENDING_BYTES using checklist edits, leaving
    // room for the first half of a split clear/paste (~6 KiB) but not the whole split (~12 KiB).
    r.drop(ada);
    expect(ada.board.addItem("filler")).toBeNull();
    const itemId = ada.board.content.items[0]!.id;
    const queuedOf = () => (ada.board as unknown as { queuedBytes: number }).queuedBytes;
    const queueLenOf = () => (ada.board as unknown as { queue: unknown[] }).queue.length;
    for (let i = 0; queuedOf() < MAX_BOARD_PENDING_BYTES - 7_500; i++) {
      const ch = String.fromCharCode(0x4e00 + (i % 1000));
      expect(ada.board.setItemText(itemId, ch.repeat(MAX_ITEM_TEXT))).toBeNull();
    }
    const queueBefore = queueLenOf();
    const bytesBefore = queuedOf();

    // Attempt a split replacement over the >2048 fragments: must fail atomically with a draft.
    const attempted = "fresh replacement text";
    expect(ada.board.editNotes(attempted)).toBe("sync_pending");
    expect(ada.board.content.notes).toBe(original);
    expect(queueLenOf()).toBe(queueBefore);
    expect(queuedOf()).toBe(bytesBefore);
    expect(ada.board.refusedNotes.map((d) => d.text)).toEqual([attempted]);

    // Also attempt a split clear: must fail atomically with an empty-text draft and intact notes.
    expect(ada.board.editNotes("")).toBe("sync_pending");
    expect(ada.board.content.notes).toBe(original);
    expect(queueLenOf()).toBe(queueBefore);
    expect(ada.board.refusedNotes.map((d) => d.text)).toEqual([attempted, ""]);

    // Reconnect and drain: a fresh reader must still see the full untouched notes.
    r.rejoin(ada);
    for (let i = 0; i < 40 && ada.board.unsent; i++) {
      serverTime += 5_000;
      settle();
    }
    expect(ada.board.unsent).toBe(false);
    const fresh = r.arrive("Fresh");
    expect(fresh.board.content.notes).toBe(original);
    expect(ada.board.content.notes).toBe(original);
  });

  it("restores the full attempted text as a draft when the server refuses a later piece of a split notes edit", () => {
    let serverTime = 0;
    const r = room(() => serverTime);
    const seed = r.arrive("Seed");
    const doc = new Y.Doc();
    let seq = 1;
    const count = 2600;
    for (let i = 0; i < count; i += 100) {
      let delta: Uint8Array | undefined;
      const capture = (u: Uint8Array) => { delta = u; };
      doc.on("update", capture);
      doc.transact(() => {
        const notes = doc.getText("notes");
        for (let j = 0; j < 100; j++) {
          notes.insert(notes.length, "ab");
          notes.delete(notes.length - 1, 1);
        }
      });
      doc.off("update", capture);
      serverTime += 1000;
      r.rooms.board(seed.conn, { t: "board", generation: 0, seq: seq++, update: toBase64(delta!) });
    }
    doc.destroy();

    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    const replacement = "R".repeat(18_000);
    ada.heldUpdates = [];
    expect(ada.board.editNotes(replacement)).toBeNull();
    vi.advanceTimersByTime(BOARD_FLUSH_MS);
    expect(ada.heldUpdates).toHaveLength(1);
    const firstPiece = ada.heldUpdates.shift()!;

    // Deliver piece 1 (pure delete of half the fragments); server holds it without broadcasting or committing.
    serverTime += 1000;
    r.deliverUpdate(ada, firstPiece);
    expect(bo.board.content.notes).toBe("a".repeat(count));
    // Meanwhile Bo inserts enough text that piece 2's insert pushes notes over MAX_NOTES.
    bo.board.editNotes(bo.board.content.notes + "B".repeat(3_000));
    serverTime += 1000;
    settle();

    // Release piece 2: server refuses with board_full, drops staged piece 1, and Ada gets the full attempted text as a draft.
    const rest = ada.heldUpdates.splice(0);
    ada.heldUpdates = null;
    for (const u of rest) {
      serverTime += 1000;
      r.deliverUpdate(ada, u);
    }
    settle();
    const expected = "a".repeat(count) + "B".repeat(3_000);
    expect(r.arrive("Fresh").board.content.notes).toBe(expected);
    expect(bo.board.content.notes).toBe(expected);
    expect(ada.board.content.notes).toBe(expected);
    expect(ada.board.refusedNotes.map((d) => d.text)).toEqual([replacement]);
    expect(ada.notices[0]).toContain("Couldn't share your notes edit.");
  });

  it("drops a whole offline split notes replacement atomically when a later piece conflicts on rebase after compaction", () => {
    let serverTime = 0;
    const r = room(() => serverTime);
    const seed = r.arrive("Seed");
    const doc = new Y.Doc();
    let seq = 1;
    const count = 5200;
    for (let i = 0; i < count; i += 100) {
      let delta: Uint8Array | undefined;
      const capture = (u: Uint8Array) => { delta = u; };
      doc.on("update", capture);
      doc.transact(() => {
        const notes = doc.getText("notes");
        for (let j = 0; j < 100; j++) {
          notes.insert(notes.length, "ab");
          notes.delete(notes.length - 1, 1);
        }
      });
      doc.off("update", capture);
      serverTime += 1000;
      r.rooms.board(seed.conn, { t: "board", generation: 0, seq: seq++, update: toBase64(delta!) });
    }
    doc.destroy();

    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    const replacement = "Ada's replacement";

    // Ada goes offline and queues a replacement over 5,200 fragmented chars (splits into 4 pieces).
    r.drop(ada);
    expect(ada.board.editNotes(replacement)).toBeNull();

    // Bo prepends "BO" and the server compacts to generation 1.
    serverTime += 1000;
    expect(bo.board.editNotes("BO" + bo.board.content.notes)).toBeNull();
    settle();
    const compactDoc = new Y.Doc();
    const compactRow = new Y.Map();
    for (const [key, value] of Object.entries({
      id: "c-split-rebase", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
    })) compactRow.set(key, value);
    compactDoc.getArray("items").push([compactRow]);
    const compactor = r.arrive("Compactor");
    serverTime += 1000;
    r.deliverUpdate(compactor, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(compactDoc)) });
    compactDoc.destroy();

    // Ada rejoins: the conflicting split replacement must drop as a whole, leaving all 5,202 chars intact.
    serverTime += 1000;
    r.rejoin(ada);
    for (let i = 0; i < 10 && ada.board.unsent; i++) {
      serverTime += 1000;
      settle();
    }
    const expected = "BO" + "a".repeat(count);
    expect(r.arrive("Fresh").board.content.notes).toBe(expected);
    expect(bo.board.content.notes).toBe(expected);
    expect(ada.board.content.notes).toBe(expected);
    expect(ada.board.refusedNotes.map((d) => d.text)).toEqual([replacement]);
  });

  it("replays a whole split notes edit on compaction while a non-final piece is in flight with no prior receipt", () => {
    let serverTime = 0;
    const r = room(() => serverTime);
    const seed = r.arrive("Seed");
    const doc = new Y.Doc();
    let seq = 1;
    const count = 2600;
    for (let i = 0; i < count; i += 100) {
      let delta: Uint8Array | undefined;
      const capture = (u: Uint8Array) => { delta = u; };
      doc.on("update", capture);
      doc.transact(() => {
        const notes = doc.getText("notes");
        for (let j = 0; j < 100; j++) {
          notes.insert(notes.length, "ab");
          notes.delete(notes.length - 1, 1);
        }
      });
      doc.off("update", capture);
      serverTime += 1000;
      r.rooms.board(seed.conn, { t: "board", generation: 0, seq: seq++, update: toBase64(delta!) });
    }
    doc.destroy();

    // Ada has no prior receipt; her first board write is a split notes replacement.
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.heldUpdates = [];
    expect(ada.board.editNotes("Replaced cleanly")).toBeNull();
    vi.advanceTimersByTime(BOARD_FLUSH_MS);
    expect(ada.heldUpdates).toHaveLength(1);
    expect(ada.heldUpdates[0]!.split).toMatchObject({ index: 0 });
    expect(ada.heldUpdates[0]!.split!.count).toBeGreaterThan(1);

    // Another member compacts the board to generation 1 while piece 0 is still in flight.
    const compactDoc = new Y.Doc();
    const compactRow = new Y.Map();
    for (const [key, value] of Object.entries({
      id: "c-nonfinal-split", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
    })) compactRow.set(key, value);
    compactDoc.getArray("items").push([compactRow]);
    const compactor = r.arrive("Compactor");
    serverTime += 1000;
    r.deliverUpdate(compactor, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(compactDoc)) });
    compactDoc.destroy();

    // Release the held gen-0 piece 0 (stale) and let the replayed gen-1 split settle.
    const held = ada.heldUpdates;
    ada.heldUpdates = null;
    for (const u of held) r.deliverUpdate(ada, u);
    for (let i = 0; i < 10 && ada.board.unsent; i++) {
      serverTime += 1000;
      settle();
    }

    expect(ada.board.content.notes).toBe("Replaced cleanly");
    expect(bo.board.content.notes).toBe("Replaced cleanly");
    expect(r.arrive("Fresh").board.content.notes).toBe("Replaced cleanly");
    expect(ada.board.refusedNotes).toEqual([]);
    expect(ada.notices).toEqual([]);
  });

  it("recovers automatically when a >15 s stall between split pieces expires server staging", () => {
    let serverTime = 0;
    const r = room(() => serverTime);
    const seed = r.arrive("Seed");
    const doc = new Y.Doc();
    let seq = 1;
    const count = 2600;
    for (let i = 0; i < count; i += 100) {
      let delta: Uint8Array | undefined;
      const capture = (u: Uint8Array) => { delta = u; };
      doc.on("update", capture);
      doc.transact(() => {
        const notes = doc.getText("notes");
        for (let j = 0; j < 100; j++) {
          notes.insert(notes.length, "ab");
          notes.delete(notes.length - 1, 1);
        }
      });
      doc.off("update", capture);
      serverTime += 1000;
      r.rooms.board(seed.conn, { t: "board", generation: 0, seq: seq++, update: toBase64(delta!) });
    }
    doc.destroy();

    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.heldUpdates = [];
    expect(ada.board.editNotes("Recovered after stall")).toBeNull();
    vi.advanceTimersByTime(BOARD_FLUSH_MS);
    expect(ada.heldUpdates).toHaveLength(1);
    const piece0 = ada.heldUpdates.shift()!;
    expect(piece0.split).toMatchObject({ index: 0 });
    // Deliver piece 0 so it stages on the server and queues piece 1.
    r.deliverUpdate(ada, piece0);
    vi.advanceTimersByTime(5);
    expect(ada.heldUpdates).toHaveLength(1);
    expect(ada.heldUpdates[0]!.split).toMatchObject({ index: 1 });

    // Stall past BOARD_SPLIT_TIMEOUT_MS on a live socket, then deliver piece 1 and let recovery finish.
    serverTime += BOARD_SPLIT_TIMEOUT_MS + 1000;
    const held = ada.heldUpdates;
    ada.heldUpdates = null;
    for (const u of held) r.deliverUpdate(ada, u);
    for (let i = 0; i < 10 && ada.board.unsent; i++) {
      serverTime += 1000;
      settle();
    }

    expect(ada.board.content.notes).toBe("Recovered after stall");
    expect(bo.board.content.notes).toBe("Recovered after stall");
    expect(r.arrive("Fresh").board.content.notes).toBe("Recovered after stall");
    expect(ada.board.refusedNotes).toEqual([]);
    expect(ada.notices).toEqual([]);
  });

  it("keeps a split notes edit as a draft instead of sending pieces to an old server without split staging", () => {
    let serverTime = 0;
    const r = room(() => serverTime);
    const seed = r.arrive("Seed");
    const doc = new Y.Doc();
    let seq = 1;
    const count = 2600;
    for (let i = 0; i < count; i += 100) {
      let delta: Uint8Array | undefined;
      const capture = (u: Uint8Array) => { delta = u; };
      doc.on("update", capture);
      doc.transact(() => {
        const notes = doc.getText("notes");
        for (let j = 0; j < 100; j++) {
          notes.insert(notes.length, "ab");
          notes.delete(notes.length - 1, 1);
        }
      });
      doc.off("update", capture);
      serverTime += 1000;
      r.rooms.board(seed.conn, { t: "board", generation: 0, seq: seq++, update: toBase64(delta!) });
    }
    doc.destroy();

    // Connect a new Board to a simulated old server (joined omits boardSplitStaging).
    const sentToOld: BoardUpdate[] = [];
    const oldNotices: string[] = [];
    const newClient = new Board({
      send: (u) => { sentToOld.push(u); },
      changed: () => {},
      notice: (m) => { oldNotices.push(m); },
      name: () => "Ada",
    });
    const initial = r.rooms.join("probe-old", ROOM, "Probe", state, null);
    const joinedMsg = initial.effects.find((e) => e.kind === "send" && e.to === "probe-old" && e.msg.t === "joined");
    if (joinedMsg?.kind !== "send" || joinedMsg.msg.t !== "joined") throw new Error("join failed");
    r.rooms.leave("probe-old", true);
    newClient.joined(joinedMsg.msg.boardEpoch, {
      board: joinedMsg.msg.board, generation: joinedMsg.msg.boardGeneration, settled: null,
    });

    // Sol's repro: replacing 2,600 fragmented chars with 18,000 chars must stay a draft and send nothing.
    const bigReplacement = "R".repeat(18_000);
    expect(newClient.editNotes(bigReplacement)).toBe("split_unsupported");
    settle();
    expect(sentToOld).toEqual([]);
    expect(newClient.content.notes).toBe("a".repeat(count));
    expect(newClient.refusedNotes.map((d) => d.text)).toEqual([bigReplacement]);
    expect(newClient.unsent).toBe(false);

    // Also verify: a queued offline split from a new server turns into a draft with notice if rejoining an old server.
    const ada = r.arrive("Ada");
    r.drop(ada);
    expect(ada.board.editNotes(bigReplacement)).toBeNull();
    ada.sent.length = 0;
    ada.board.joined(joinedMsg.msg.boardEpoch, {
      board: joinedMsg.msg.board, generation: joinedMsg.msg.boardGeneration, settled: null,
    });
    settle();
    expect(ada.sent).toEqual([]);
    expect(ada.board.content.notes).toBe("a".repeat(count));
    expect(ada.board.refusedNotes.map((d) => d.text)).toEqual([bigReplacement]);
    expect(ada.notices).toEqual([REFUSALS.split_unsupported]);
    expect(ada.board.unsent).toBe(false);
  });

  it("handles a board_upgrade refusal cleanly without data loss or a retry loop", () => {
    const r = room();
    const ada = r.arrive("Ada");
    ada.board.editNotes("original");
    settle();

    // Simulate an old client (boardVersion = 1) connecting to the new server and trying to edit notes.
    const oldSent: BoardUpdate[] = [];
    const oldNotices: string[] = [];
    const oldBoard = new Board({
      send: (u) => {
        oldSent.push(u);
        for (const e of r.rooms.board("old-conn", u)) {
          if (e.kind === "send" && e.to === "old-conn" && e.msg.t === "board-reply") oldBoard.reply(e.msg);
        }
      },
      changed: () => {},
      notice: (m) => { oldNotices.push(m); },
      name: () => "Old",
    });
    const joinRes = r.rooms.join("old-conn", ROOM, "Old", state, null, false, oldBoard.writerId, undefined, 1);
    const joinedMsg = joinRes.effects.find((e) => e.kind === "send" && e.to === "old-conn" && e.msg.t === "joined");
    if (joinedMsg?.kind !== "send" || joinedMsg.msg.t !== "joined") throw new Error("join failed");
    oldBoard.joined(joinedMsg.msg.boardEpoch, {
      board: joinedMsg.msg.board, generation: joinedMsg.msg.boardGeneration, settled: null,
      splitStaging: joinedMsg.msg.boardSplitStaging === true,
    });
    expect(BOARD_PROTOCOL_VERSION).toBeGreaterThan(1);

    expect(oldBoard.editNotes("old tab edit")).toBeNull();
    settle();
    settle();
    expect(oldSent).toHaveLength(1);
    expect(oldBoard.unsent).toBe(false);
    expect(oldBoard.content.notes).toBe("original");
    expect(ada.board.content.notes).toBe("original");
    expect(oldBoard.refusedNotes.map((d) => d.text)).toEqual(["old tab edit"]);
    expect(oldNotices).toEqual(["Couldn't share your notes edit. Refresh the page to keep editing the board."]);
  });

  it("restarts an interrupted split notes replacement cleanly after disconnecting mid-split", () => {
    let serverTime = 0;
    const r = room(() => serverTime);
    const seed = r.arrive("Seed");
    const doc = new Y.Doc();
    let seq = 1;
    const count = 2600;
    for (let i = 0; i < count; i += 100) {
      let delta: Uint8Array | undefined;
      const capture = (u: Uint8Array) => { delta = u; };
      doc.on("update", capture);
      doc.transact(() => {
        const notes = doc.getText("notes");
        for (let j = 0; j < 100; j++) {
          notes.insert(notes.length, "ab");
          notes.delete(notes.length - 1, 1);
        }
      });
      doc.off("update", capture);
      serverTime += 1000;
      r.rooms.board(seed.conn, { t: "board", generation: 0, seq: seq++, update: toBase64(delta!) });
    }
    doc.destroy();

    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    const replacement = "cleanly replaced after drop";
    ada.heldUpdates = [];
    expect(ada.board.editNotes(replacement)).toBeNull();
    vi.advanceTimersByTime(BOARD_FLUSH_MS);
    expect(ada.heldUpdates).toHaveLength(1);
    const firstPiece = ada.heldUpdates.shift()!;

    // Piece 0 is staged on the server, then Ada drops before piece 1 is sent.
    serverTime += 1000;
    r.deliverUpdate(ada, firstPiece);
    expect(bo.board.content.notes).toBe("a".repeat(count));
    r.drop(ada);
    ada.heldUpdates = null;

    // On rejoin, Ada rebases and replays the full replacement atomically from piece 0.
    serverTime += 1000;
    r.rejoin(ada);
    for (let i = 0; i < 10 && ada.board.unsent; i++) {
      serverTime += 1000;
      settle();
    }
    expect(ada.board.unsent).toBe(false);
    expect(r.arrive("Fresh").board.content.notes).toBe(replacement);
    expect(bo.board.content.notes).toBe(replacement);
    expect(ada.board.content.notes).toBe(replacement);
    expect(ada.board.refusedNotes).toEqual([]);
  });

  it("drops remaining pieces and keeps the full attempted draft when the first piece of a split notes edit is refused", () => {
    let serverTime = 0;
    const r = room(() => serverTime);
    const seed = r.arrive("Seed");
    const doc = new Y.Doc();
    let seq = 1;
    const count = 5200;
    for (let i = 0; i < count; i += 100) {
      let delta: Uint8Array | undefined;
      const capture = (u: Uint8Array) => { delta = u; };
      doc.on("update", capture);
      doc.transact(() => {
        const notes = doc.getText("notes");
        for (let j = 0; j < 100; j++) {
          notes.insert(notes.length, "ab");
          notes.delete(notes.length - 1, 1);
        }
      });
      doc.off("update", capture);
      serverTime += 1000;
      r.rooms.board(seed.conn, { t: "board", generation: 0, seq: seq++, update: toBase64(delta!) });
    }
    doc.destroy();

    const ada = r.arrive("Ada");
    const original = "a".repeat(count);
    const replacement = "final full text";
    ada.heldUpdates = [];
    expect(ada.board.editNotes(replacement)).toBeNull();
    vi.advanceTimersByTime(BOARD_FLUSH_MS);
    expect(ada.heldUpdates).toHaveLength(1);
    const first = ada.heldUpdates.shift()!;

    // Simulate the server refusing piece 1 (e.g., board_full) while pieces 2..4 are still queued.
    ada.heldUpdates = null;
    const snap = r.arrive("Snap");
    ada.board.reply({
      t: "board-reply",
      seq: first.seq,
      code: "board_full",
      message: "The board has reached its storage limit.",
      board: toBase64(Y.encodeStateAsUpdate((snap.board as unknown as { doc: Y.Doc }).doc)),
      generation: 0,
      settled: { seq: first.seq, generation: 0, code: "board_full", message: "The board has reached its storage limit." },
    });
    settle();

    expect(ada.board.unsent).toBe(false);
    expect(ada.board.content.notes).toBe(original);
    expect(r.arrive("Fresh").board.content.notes).toBe(original);
    expect(ada.board.refusedNotes.map((d) => d.text)).toEqual([replacement]);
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

  it("keeps a draft when a replayed notes edit sits on a remote splice boundary after compaction", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.board.editNotes("Plan:\nBuy milk.\n");
    settle();

    r.drop(bo);
    bo.board.editNotes("Plan:\nBuy milk and eggs.\n");
    ada.board.editNotes("Plan for Saturday:\nBuy milk. Call Sam.\n");
    settle();

    // Trigger compaction before Bo rejoins.
    const seed = new Y.Doc();
    const compactRow = new Y.Map();
    for (const [key, value] of Object.entries({
      id: "c1", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
    })) compactRow.set(key, value);
    seed.getArray("items").push([compactRow]);
    const seeder = r.arrive("Seed");
    r.deliverUpdate(seeder, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
    seed.destroy();

    r.rejoin(bo);
    settle();
    expect(ada.board.content.notes).toBe("Plan for Saturday:\nBuy milk. Call Sam.\n");
    expect(bo.board.content.notes).toBe("Plan for Saturday:\nBuy milk. Call Sam.\n");
    expect(bo.board.refusedNotes.map((d) => d.text)).toEqual(["Plan:\nBuy milk and eggs.\n"]);
  });

  it("collapses multiple conflicting keystrokes during one rebase into a single draft", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.board.editNotes("hello world");
    settle();

    r.drop(bo);
    for (const next of ["he1lo world", "he12lo world", "he123lo world", "he1234lo world", "he12345lo world"]) {
      bo.board.editNotes(next);
    }
    ada.board.editNotes("hi there");
    settle();

    const seed = new Y.Doc();
    const compactRow = new Y.Map();
    for (const [key, value] of Object.entries({
      id: "c2", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
    })) compactRow.set(key, value);
    seed.getArray("items").push([compactRow]);
    const seeder = r.arrive("Seed");
    r.deliverUpdate(seeder, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
    seed.destroy();

    r.rejoin(bo);
    settle();
    expect(bo.board.content.notes).toBe("hi there");
    expect(bo.board.refusedNotes.map((d) => d.text)).toEqual(["he12345lo world"]);
  });

  it("replays edits made before the first joined snapshot onto the initial board", () => {
    const r = room();
    const ada = r.arrive("Ada");
    ada.board.addItem("Already there");
    settle();

    // Bo edits locally before his first `joined` arrives.
    const sent: BoardUpdate[] = [];
    const boConn = "early-bo";
    const bo = new Board({
      send: (update) => {
        sent.push(update);
        const effects = r.rooms.board(boConn, update);
        for (const e of effects) {
          if (e.kind !== "send") continue;
          if (e.to === boConn && e.msg.t === "board-reply") bo.reply(e.msg);
          if (e.to === ada.conn && e.msg.t === "board") ada.board.receive(e.msg.update);
        }
      },
      changed: () => undefined,
      notice: () => undefined,
      name: () => "Bo",
    });
    expect(bo.addItem("Before join")).toBeNull();
    expect(bo.editNotes("Early note")).toBeNull();
    expect(sent).toHaveLength(0);

    const joined = r.rooms.join(boConn, ROOM, "Bo", state, null, false, bo.writerId);
    const msg = joined.effects.find((e) => e.kind === "send" && e.to === boConn && e.msg.t === "joined");
    if (msg?.kind !== "send" || msg.msg.t !== "joined") throw new Error("join failed");
    expect(bo.joined(msg.msg.boardEpoch, { board: msg.msg.board, generation: msg.msg.boardGeneration, settled: msg.msg.boardSettled })).toBe(true);
    settle();

    expect(texts(bo)).toEqual(["Already there", "Before join"]);
    expect(texts(ada.board)).toEqual(["Already there", "Before join"]);
    expect(ada.board.content.notes).toBe("Early note");
    expect(bo.content.notes).toBe("Early note");
    bo.close();
  });

  it("keeps a lost offline checklist rewrite as a copyable draft and notifies the writer", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.board.addItem("Bring snacks");
    ada.board.addItem("Bring drinks");
    settle();
    const [snacks, drinks] = ada.board.content.items;

    r.drop(bo);
    ada.board.remove(snacks!.id);
    settle();
    bo.board.setItemText(snacks!.id, "Bring tacos and salsa");
    bo.board.setDone(drinks!.id, true);
    r.rejoin(bo);
    settle();

    expect(bo.board.content.items).toEqual([{ ...drinks!, done: true, doneBy: "Bo" }]);
    expect(ada.board.content.items).toEqual(bo.board.content.items);
    expect(bo.board.refusedItems.map((d) => d.text)).toEqual(["Bring tacos and salsa"]);
    expect(bo.notices).toEqual(["That checklist item was removed while you were editing it. Your text is saved in Unshared checklist draft."]);
    bo.board.dismissRefusedItem(bo.board.refusedItems[0]!.id);
    expect(bo.board.refusedItems).toEqual([]);
  });

  it("keeps a concurrent checklist rewrite as a draft when the server refuses a write to a removed row", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.board.addItem("Bring snacks");
    ada.board.addItem("Bring drinks");
    settle();
    const [snacks, drinks] = ada.board.content.items;

    bo.heldUpdates = [];
    bo.board.setItemText(snacks!.id, "Bring guacamole");
    bo.board.setDone(drinks!.id, true);
    settle();
    ada.board.remove(snacks!.id);
    settle();
    const held = bo.heldUpdates;
    bo.heldUpdates = null;
    for (const u of held) r.deliverUpdate(bo, u);
    settle();

    expect(bo.board.content.items).toEqual([{ ...drinks!, done: true, doneBy: "Bo" }]);
    expect(ada.board.content.items).toEqual(bo.board.content.items);
    expect(bo.board.refusedItems.map((d) => d.text)).toEqual(["Bring guacamole"]);
    expect(bo.notices).toEqual(["Couldn't share your checklist edit. That checklist item was removed. Your text is saved in Unshared checklist draft."]);
  });

  it("keeps authored checklist text when a refused batch also ticks or moves the same row", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.board.addItem("Bring snacks");
    ada.board.addItem("Bring drinks");
    settle();
    const [snacks, drinks] = ada.board.content.items;

    // Bo renames snacks twice and ticks it in one batch while Ada removes snacks.
    bo.heldUpdates = [];
    bo.board.setItemText(snacks!.id, "Bring salsa");
    bo.board.setItemText(snacks!.id, "Bring chips and salsa");
    bo.board.setDone(snacks!.id, true);
    settle();
    ada.board.remove(snacks!.id);
    settle();
    const held = bo.heldUpdates;
    bo.heldUpdates = null;
    for (const u of held) r.deliverUpdate(bo, u);
    settle();

    expect(bo.board.content.items).toEqual([drinks!]);
    expect(bo.board.refusedItems.map((d) => d.text)).toEqual(["Bring chips and salsa"]);
    expect(bo.notices).toEqual(["Couldn't share your checklist edit. That checklist item was removed. Your text is saved in Unshared checklist draft."]);
  });

  it.each(["before-ack", "after-ack"] as const)("keeps the losing author's checklist text as a draft on concurrent rename (%s)", (when) => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    // Deterministic staging clientID ordering so "before-ack" makes Bo lose at ACK and "after-ack" makes Ada lose after her ACK.
    const stagingOf = (b: Board) => (b as unknown as { staging: Y.Doc }).staging;
    stagingOf(ada.board).clientID = when === "before-ack" ? 200_000 : 100_000;
    stagingOf(bo.board).clientID = when === "before-ack" ? 100_000 : 200_000;
    ada.board.addItem("Bring snacks");
    settle();
    const snacks = ada.board.content.items[0]!;

    // Ada's rename reaches the server and is ACKed before Bo's concurrent rename is released.
    bo.heldUpdates = [];
    ada.board.setItemText(snacks.id, "Ada's crisps");
    bo.board.setItemText(snacks.id, "Bo's nachos");
    settle();
    expect(ada.board.unsent).toBe(false);
    expect(ada.board.content.items[0]!.text).toBe("Ada's crisps");
    const held = bo.heldUpdates;
    bo.heldUpdates = null;
    for (const u of held) r.deliverUpdate(bo, u);
    settle();

    const expectedWinner = when === "before-ack" ? "Ada's crisps" : "Bo's nachos";
    const loser = when === "before-ack" ? bo : ada;
    const winnerTab = when === "before-ack" ? ada : bo;
    const lostText = when === "before-ack" ? "Bo's nachos" : "Ada's crisps";
    expect(ada.board.content.items[0]!.text).toBe(expectedWinner);
    expect(bo.board.content.items[0]!.text).toBe(expectedWinner);
    expect(loser.board.refusedItems.map((d) => d.text)).toEqual([lostText]);
    expect(loser.notices).toEqual(["A friend edited that item at the same time. Your text is saved in Unshared checklist draft."]);
    expect(winnerTab.board.refusedItems).toEqual([]);

    // Sequential rename after seeing the settled text must not create a spurious draft.
    loser.board.dismissRefusedItem(loser.board.refusedItems[0]!.id);
    loser.notices.length = 0;
    winnerTab.notices.length = 0;
    loser.board.setItemText(snacks.id, "Everyone's popcorn");
    settle();
    expect(ada.board.content.items[0]!.text).toBe("Everyone's popcorn");
    expect(bo.board.content.items[0]!.text).toBe("Everyone's popcorn");
    expect(winnerTab.board.refusedItems).toEqual([]);
    expect(loser.board.refusedItems).toEqual([]);
  });

  it.each([false, true])("keeps Ada's acked checklist rename as a draft when a concurrent rename lands while she is offline (compacted: %s)", (compact) => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    const stagingOf = (b: Board) => (b as unknown as { staging: Y.Doc }).staging;
    stagingOf(ada.board).clientID = 100_000;
    stagingOf(bo.board).clientID = 200_000;
    ada.board.addItem("Bring snacks");
    settle();
    const snacks = ada.board.content.items[0]!;

    // Bo starts a concurrent rename before receiving Ada's rename.
    bo.heldUpdates = [];
    ada.board.setItemText(snacks.id, "Ada's crisps");
    bo.board.setItemText(snacks.id, "Bo's nachos");
    settle();
    expect(ada.board.unsent).toBe(false);
    expect(ada.board.content.items[0]!.text).toBe("Ada's crisps");

    // Ada disconnects before Bo's concurrent rename reaches the server.
    r.drop(ada);
    const held = bo.heldUpdates;
    bo.heldUpdates = null;
    for (const u of held) r.deliverUpdate(bo, u);
    settle();
    expect(bo.board.content.items[0]!.text).toBe("Bo's nachos");

    if (compact) {
      const seed = new Y.Doc();
      const compactRow = new Y.Map();
      for (const [key, value] of Object.entries({
        id: "c-conc-off", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
      })) compactRow.set(key, value);
      seed.getArray("items").push([compactRow]);
      const seeder = r.arrive("Seed");
      r.deliverUpdate(seeder, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
      seed.destroy();
    }

    r.rejoin(ada);
    settle();
    expect(ada.board.content.items.find((i) => i.id === snacks.id)!.text).toBe("Bo's nachos");
    expect(ada.board.refusedItems.map((d) => d.text)).toEqual(["Ada's crisps"]);
    expect(ada.notices).toEqual(["A friend edited that item at the same time. Your text is saved in Unshared checklist draft."]);
  });

  it("strips stale tv metadata and keeps Ada's draft when a legacy tab wins a concurrent rename directly", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const stagingOf = (b: Board) => (b as unknown as { staging: Y.Doc }).staging;
    stagingOf(ada.board).clientID = 100_000;
    ada.board.addItem("Bring snacks");
    settle();
    const snacks = ada.board.content.items[0]!;

    // Snapshot before Ada's rename so a stale (pre-tv) tab can send a concurrent text-only write.
    const legacy = new Y.Doc();
    legacy.clientID = 200_000;
    Y.applyUpdate(legacy, Y.encodeStateAsUpdate((ada.board as unknown as { doc: Y.Doc }).doc));
    const legacyConn = "legacy-direct";
    r.rooms.join(legacyConn, ROOM, "OldTab", state, null);

    // Ada renames and gets ACKed.
    ada.board.setItemText(snacks.id, "Ada's crisps");
    settle();
    expect(ada.board.unsent).toBe(false);
    expect(ada.board.content.items[0]!.text).toBe("Ada's crisps");

    // Stale tab writes ONLY `text` (no `tv`/`tvBase`) and wins LWW.
    let legacyUpdate: Uint8Array | undefined;
    legacy.on("update", (u: Uint8Array) => { legacyUpdate = u; });
    legacy.getArray<Y.Map<unknown>>("items").get(0).set("text", "Legacy chips");
    const effects = r.rooms.board(legacyConn, { t: "board", generation: 0, seq: 1, update: toBase64(legacyUpdate!) });
    for (const e of effects) {
      if (e.kind === "send" && e.to === ada.conn && e.msg.t === "board") ada.board.receive(e.msg.update);
    }
    legacy.destroy();

    // Server cleared tv/tvBase, Ada sees Legacy chips and keeps her acked rename as a draft.
    const fresh = r.arrive("Fresh");
    const freshRow = (fresh.board as unknown as { doc: Y.Doc }).doc.getArray<Y.Map<unknown>>("items").get(0);
    expect(freshRow.get("text")).toBe("Legacy chips");
    expect(freshRow.has("tv")).toBe(false);
    expect(freshRow.has("tvBase")).toBe(false);
    expect(ada.board.content.items[0]!.text).toBe("Legacy chips");
    expect(ada.board.refusedItems.map((d) => d.text)).toEqual(["Ada's crisps"]);
    expect(ada.notices).toEqual(["A friend edited that item at the same time. Your text is saved in Unshared checklist draft."]);
  });

  it.each([false, true])("does not let a later modern rename inherit stale tv after a legacy overwrite while author is offline (compacted: %s)", (compact) => {
    const r = room();
    const ada = r.arrive("Ada");
    const cy = r.arrive("Cy");
    const stagingOf = (b: Board) => (b as unknown as { staging: Y.Doc }).staging;
    stagingOf(ada.board).clientID = 100_000;
    ada.board.addItem("Bring snacks");
    settle();
    const snacks = ada.board.content.items[0]!;

    // Capture pre-rename state for a stale tab before Ada renames.
    const legacy = new Y.Doc();
    legacy.clientID = 200_000;
    Y.applyUpdate(legacy, Y.encodeStateAsUpdate((ada.board as unknown as { doc: Y.Doc }).doc));
    const legacyConn = "legacy-offline";
    r.rooms.join(legacyConn, ROOM, "OldTab", state, null);

    ada.board.setItemText(snacks.id, "Ada's crisps");
    settle();
    expect(ada.board.unsent).toBe(false);
    r.drop(ada);

    // Stale tab overwrites text only; server clears tv/tvBase and relays to Cy.
    let legacyUpdate: Uint8Array | undefined;
    legacy.on("update", (u: Uint8Array) => { legacyUpdate = u; });
    legacy.getArray<Y.Map<unknown>>("items").get(0).set("text", "Legacy chips");
    const effects = r.rooms.board(legacyConn, { t: "board", generation: 0, seq: 1, update: toBase64(legacyUpdate!) });
    for (const e of effects) {
      if (e.kind === "send" && e.to === cy.conn && e.msg.t === "board") cy.board.receive(e.msg.update);
    }
    legacy.destroy();
    expect(cy.board.content.items[0]!.text).toBe("Legacy chips");

    // Cy (modern) renames the legacy text before Ada reconnects; Cy must not inherit Ada's tv.
    cy.board.setItemText(snacks.id, "Cy's popcorn");
    settle();
    expect(cy.board.content.items[0]!.text).toBe("Cy's popcorn");
    const cyRow = (cy.board as unknown as { doc: Y.Doc }).doc.getArray<Y.Map<unknown>>("items").get(0);
    expect(cyRow.get("tvBase")).toEqual([]);

    if (compact) {
      const seed = new Y.Doc();
      const compactRow = new Y.Map();
      for (const [key, value] of Object.entries({
        id: "c-legacy-off", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
      })) compactRow.set(key, value);
      seed.getArray("items").push([compactRow]);
      const seeder = r.arrive("Seed");
      r.deliverUpdate(seeder, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
      seed.destroy();
    }

    r.rejoin(ada);
    settle();
    expect(ada.board.content.items.find((i) => i.id === snacks.id)!.text).toBe("Cy's popcorn");
    expect(ada.board.refusedItems.map((d) => d.text)).toEqual(["Ada's crisps"]);
    expect(ada.notices).toEqual(["A friend edited that item at the same time. Your text is saved in Unshared checklist draft."]);
  });

  it("clears orphaned tv and keeps Ada's draft when a modern rename loses text to a legacy write on an unversioned row", () => {
    const r = room();
    const legacyConn = "legacy-seed";
    r.rooms.join(legacyConn, ROOM, "OldTab", state, null);
    const legacy = new Y.Doc();
    legacy.clientID = 200_000;
    let legacyAdd: Uint8Array | undefined;
    legacy.on("update", (u: Uint8Array) => { legacyAdd = u; });
    const legacyRow = new Y.Map<unknown>();
    for (const [k, v] of Object.entries({ id: "unver-1", text: "Original", done: false, doneBy: null, by: "OldTab", pos: "00w" })) {
      legacyRow.set(k, v);
    }
    legacy.getArray("items").push([legacyRow]);
    r.rooms.board(legacyConn, { t: "board", generation: 0, seq: 1, update: toBase64(legacyAdd!) });

    const ada = r.arrive("Ada");
    const cy = r.arrive("Cy");
    const stagingOf = (b: Board) => (b as unknown as { staging: Y.Doc }).staging;
    stagingOf(ada.board).clientID = 100_000;

    // Ada holds a concurrent rename while the legacy tab renames first.
    ada.heldUpdates = [];
    ada.board.setItemText("unver-1", "Ada's crisps");
    settle();

    let legacyRename: Uint8Array | undefined;
    legacy.on("update", (u: Uint8Array) => { legacyRename = u; });
    legacy.getArray<Y.Map<unknown>>("items").get(0).set("text", "Legacy chips");
    const legacyEffects = r.rooms.board(legacyConn, { t: "board", generation: 0, seq: 2, update: toBase64(legacyRename!) });
    for (const e of legacyEffects) {
      if (e.kind === "send" && e.msg.t === "board") {
        if (e.to === ada.conn) ada.board.receive(e.msg.update);
        if (e.to === cy.conn) cy.board.receive(e.msg.update);
      }
    }
    legacy.destroy();

    // Release Ada's rename: Ada loses text to legacy (100k < 200k), server strips Ada's orphan tv.
    const held = ada.heldUpdates.splice(0);
    ada.heldUpdates = null;
    for (const u of held) r.deliverUpdate(ada, u);
    settle();

    const fresh = r.arrive("Fresh");
    const freshRow = (fresh.board as unknown as { doc: Y.Doc }).doc.getArray<Y.Map<unknown>>("items").get(0);
    expect(freshRow.get("text")).toBe("Legacy chips");
    expect(freshRow.has("tv")).toBe(false);
    expect(freshRow.has("tvBase")).toBe(false);
    expect(ada.board.content.items[0]!.text).toBe("Legacy chips");
    expect(ada.board.refusedItems.map((d) => d.text)).toEqual(["Ada's crisps"]);
    expect(ada.notices).toEqual(["A friend edited that item at the same time. Your text is saved in Unshared checklist draft."]);
  });

  it("detects a conflict when replaying an offline rename onto an unversioned row changed by a legacy tab", () => {
    const r = room();
    const legacyConn = "legacy-replay";
    r.rooms.join(legacyConn, ROOM, "OldTab", state, null);
    const legacy = new Y.Doc();
    let legacyUpdate: Uint8Array | undefined;
    legacy.on("update", (u: Uint8Array) => { legacyUpdate = u; });
    const legacyRow = new Y.Map<unknown>();
    for (const [k, v] of Object.entries({ id: "unver-2", text: "Original", done: false, doneBy: null, by: "OldTab", pos: "00w" })) {
      legacyRow.set(k, v);
    }
    legacy.getArray("items").push([legacyRow]);
    r.rooms.board(legacyConn, { t: "board", generation: 0, seq: 1, update: toBase64(legacyUpdate!) });

    const ada = r.arrive("Ada");
    r.drop(ada);
    ada.board.setItemText("unver-2", "Ada's crisps");

    // Legacy tab renames the unversioned row while Ada is offline, then compaction forces replay.
    legacy.getArray<Y.Map<unknown>>("items").get(0).set("text", "Legacy chips");
    r.rooms.board(legacyConn, { t: "board", generation: 0, seq: 2, update: toBase64(legacyUpdate!) });
    legacy.destroy();

    const seed = new Y.Doc();
    const compactRow = new Y.Map();
    for (const [key, value] of Object.entries({
      id: "c-unver-replay", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
    })) compactRow.set(key, value);
    seed.getArray("items").push([compactRow]);
    const seeder = r.arrive("Seed");
    r.deliverUpdate(seeder, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
    seed.destroy();

    r.rejoin(ada);
    settle();
    expect(ada.board.content.items.find((i) => i.id === "unver-2")!.text).toBe("Legacy chips");
    expect(ada.board.refusedItems.map((d) => d.text)).toEqual(["Ada's crisps"]);
    expect(ada.notices).toEqual(["A friend edited that item at the same time. Your text is saved in Unshared checklist draft."]);
  });

  it.each(["lost-reply", "reconnect-resend", "compaction-away"] as const)(
    "does not create a false draft for a sequential rename after %s",
    (mode) => {
      const r = room();
      const ada = r.arrive("Ada");
      const bo = r.arrive("Bo");
      ada.board.addItem("Bring snacks");
      settle();
      const snacks = ada.board.content.items[0]!;

      if (mode === "lost-reply" || mode === "reconnect-resend") {
        ada.heldReplies = [];
        ada.board.setItemText(snacks.id, "Ada's crisps");
        settle();
        expect(bo.board.content.items[0]!.text).toBe("Ada's crisps");
        if (mode === "reconnect-resend") r.drop(ada);

        // Bo sequentially renames Ada's text twice (two separate flushed updates).
        bo.board.setItemText(snacks.id, "Bo's chips");
        settle();
        bo.board.setItemText(snacks.id, "Bo's chips and dip");
        settle();

        ada.heldReplies = null;
        if (mode === "lost-reply") {
          vi.advanceTimersByTime(BOARD_ACK_MS + BOARD_FLUSH_MS);
        } else {
          r.rejoin(ada);
        }
        settle();
      } else {
        // Acked rename, then Ada drops, Bo sequentially renames twice, and compaction runs while away.
        ada.board.setItemText(snacks.id, "Ada's crisps");
        settle();
        expect(ada.board.unsent).toBe(false);
        r.drop(ada);

        bo.board.setItemText(snacks.id, "Bo's chips");
        settle();
        bo.board.setItemText(snacks.id, "Bo's chips and dip");
        settle();

        const seed = new Y.Doc();
        const compactRow = new Y.Map();
        for (const [key, value] of Object.entries({
          id: "c-seq-away", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
        })) compactRow.set(key, value);
        seed.getArray("items").push([compactRow]);
        const seeder = r.arrive("Seed");
        r.deliverUpdate(seeder, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
        seed.destroy();

        r.rejoin(ada);
        settle();
      }

      expect(ada.board.content.items.find((i) => i.id === snacks.id)!.text).toBe("Bo's chips and dip");
      expect(ada.board.refusedItems).toEqual([]);
      expect(ada.notices).toEqual([]);
    },
  );

  it.each([false, true])("gives a notice when a queued move loses both anchors (compacted: %s)", (compact) => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    for (const text of ["Alpha", "Beta", "Gamma"]) ada.board.addItem(text);
    settle();
    const [alpha, beta, gamma] = ada.board.content.items;

    r.drop(bo);
    // Bo moves Alpha down between Beta and Gamma.
    bo.board.move(alpha!.id, 1);
    // Ada removes both anchors (Beta and Gamma) and adds Delta.
    ada.board.remove(beta!.id);
    ada.board.remove(gamma!.id);
    ada.board.addItem("Delta");
    settle();

    if (compact) {
      const seed = new Y.Doc();
      const compactRow = new Y.Map();
      for (const [key, value] of Object.entries({
        id: "c-move", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
      })) compactRow.set(key, value);
      seed.getArray("items").push([compactRow]);
      const seeder = r.arrive("Seed");
      r.deliverUpdate(seeder, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
      seed.destroy();
    }

    r.rejoin(bo);
    settle();
    expect(bo.notices).toEqual(["Couldn't move “Alpha”."]);
    expect(texts(bo.board)).toEqual(texts(ada.board));
    expect(texts(ada.board)[0]).toBe("Alpha");
  });

  it("keeps authored checklist text recoverable after receipt eviction and compaction instead of resurrecting removed rows", () => {
    const r = room();
    const ada = r.arrive("Ada");
    const bo = r.arrive("Bo");
    ada.heldReplies = [];
    ada.board.addItem("Bring board games");
    settle();
    expect(texts(bo.board)).toEqual(["Bring board games"]);
    const itemId = bo.board.content.items[0]!.id;

    r.drop(ada);
    bo.board.remove(itemId);
    settle();

    for (let i = 0; i < MAX_BOARD_WRITERS; i++) {
      const conn = `evict-item-${i}`;
      r.rooms.join(conn, ROOM, "Other", state, null);
      r.rooms.board(conn, { t: "board", generation: 0, seq: 1, update: "AAA=" });
      r.rooms.leave(conn, true);
    }
    const seed = new Y.Doc();
    const compactRow = new Y.Map();
    for (const [key, value] of Object.entries({
      id: "c-evict", text: "Compact", done: false, doneBy: null, by: "Seed", pos: "V".repeat(BOARD_COMPACT_POSITION),
    })) compactRow.set(key, value);
    seed.getArray("items").push([compactRow]);
    const seeder = r.arrive("Seed");
    r.deliverUpdate(seeder, { t: "board", generation: 0, seq: 1, update: toBase64(Y.encodeStateAsUpdate(seed)) });
    seed.destroy();

    ada.heldReplies = null;
    r.rejoin(ada);
    settle();
    expect(texts(bo.board)).toEqual(["Compact"]);
    expect(texts(ada.board)).toEqual(["Compact"]);
    expect(ada.board.refusedItems.map((d) => d.text)).toEqual(["Bring board games"]);
    expect(ada.notices).toEqual(["Couldn't confirm your checklist item. Review it in Unshared checklist draft."]);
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

describe("compositionSplice", () => {
  it("uses the compositionstart range so inserting a repeated character does not drift into a peer delete", () => {
    // Base "x語語y", caret at 1, commit "語" -> "x語語語y" while peer deletes [2,4).
    const splice = compositionSplice("x語語y", "x語語語y", 1, 1);
    expect(splice).toEqual({ start: 1, removed: 0, inserted: "語" });
    expect(mapSplice(splice, [{ retain: 2 }, { delete: 2 }])).toEqual({ start: 1, removed: 0, inserted: "語" });
    // Selection replacement keeps exact start/removed even when inserted matches surrounding text.
    expect(compositionSplice("a語b語c", "a語語語c", 2, 3)).toEqual({ start: 2, removed: 1, inserted: "語" });
  });
});

describe("mapSplice", () => {
  it("rejects remote inserts inside a replaced selection and preserves edits outside it", () => {
    const replaceBC = { start: 1, removed: 2, inserted: "語" }; // replacing "bc" in "abcd"
    // Remote insert strictly inside "bc" ("abXcd") -> ambiguous overlap, returns null.
    expect(mapSplice(replaceBC, [{ retain: 2 }, { insert: "X" }])).toBeNull();
    // Remote delete overlapping "bc" ("abd") -> ambiguous overlap, returns null.
    expect(mapSplice(replaceBC, [{ retain: 2 }, { delete: 1 }])).toBeNull();
    // Remote insert right before "bc" ("aXbcd") -> shifts start past X, preserving X ("aX語d").
    expect(mapSplice(replaceBC, [{ retain: 1 }, { insert: "X" }])).toEqual({ start: 2, removed: 2, inserted: "語" });
    // Remote insert right after "bc" ("abcYd") -> leaves [1,3) untouched, preserving Y ("a語Yd").
    expect(mapSplice(replaceBC, [{ retain: 3 }, { insert: "Y" }])).toEqual({ start: 1, removed: 2, inserted: "語" });
    // Remote delete strictly before "bc" ("bcd") -> shifts start left.
    expect(mapSplice(replaceBC, [{ delete: 1 }])).toEqual({ start: 0, removed: 2, inserted: "語" });
    // Caret insert ("hello| world") with remote delete spanning caret -> null.
    expect(mapSplice({ start: 5, removed: 0, inserted: "你" }, [{ retain: 3 }, { delete: 4 }])).toBeNull();
    // Caret insert with remote insert before caret -> shifts start right.
    expect(mapSplice({ start: 5, removed: 0, inserted: "你" }, [{ insert: "! " }])).toEqual({ start: 7, removed: 0, inserted: "你" });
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

  it("keeps the title, item, and tick attribution in code spans when they contain GFM autolinks", () => {
    const md = boardMarkdown("https://example.com", {
      items: [{ id: "1", text: "www.example.com", done: true, doneBy: "ada@example.com", by: "Bo" }],
      notes: "https://notes.example.com",
    });
    expect(md).toBe("# ` https://example.com `\n\n- [x] ` www.example.com ` (ticked by ` ada@example.com `)\n\n## Notes\n\nhttps://notes.example.com\n");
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
