import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { Rooms, type Effect } from "../src/server/rooms.ts";
import { SignalingSession } from "../src/server/signaling.ts";
import {
  BOARD_BURST,
  BOARD_COMPACT_BURST,
  BOARD_COMPACT_BYTES,
  BOARD_COMPACT_GROWTH_BYTES,
  BOARD_COMPACT_POSITION,
  BOARD_COMPACT_REFILL_MS,
  BOARD_POSITION_RE,
  BOARD_PROTOCOL_VERSION,
  BOARD_REFILL_MS,
  BOARD_ROOM_BURST,
  BOARD_SPLIT_TIMEOUT_MS,
  BOARD_TOKEN_BYTES,
  MAX_BOARD_ITEMS,
  MAX_BOARD_NEW_CLIENTS,
  MAX_BOARD_OWNERS,
  MAX_BOARD_SPLIT_PIECES,
  MAX_BOARD_STAGED_BYTES,
  MAX_BOARD_STATE_BYTES,
  MAX_BOARD_UPDATE_BYTES,
  MAX_BOARD_UPDATE_DELETE_RANGES,
  MAX_BOARD_UPDATE_STRUCTS,
  MAX_ITEM_TEXT,
  MAX_NOTES,
  MAX_TEXT_ANCESTRY,
  fromBase64,
  toBase64,
} from "../src/shared/board.ts";
import { parseClientMessage, type MemberState, type RoomId, type ServerMessage } from "../src/shared/protocol.ts";
import { BALLOT_PREFIX, MAX_VOTES, MAX_VOTE_OPTION, MAX_VOTE_OPTIONS, MAX_VOTE_QUESTION, voterKey } from "../src/shared/votes.ts";

const ROOM = "AAAAAAAAAAAAAAAAAAAAAA" as RoomId;
const state: MemberState = { muted: false, hasMic: true, share: null };

function setup() {
  const now = { t: 0 };
  let n = 0;
  const rooms = new Rooms({ now: () => now.t, makeId: (bytes) => `id${String(++n).padStart(bytes, "0")}` });
  return { rooms, now };
}

function sent(effects: Effect[], to: string): ServerMessage[] {
  return effects.flatMap((e) => (e.kind === "send" && e.to === to ? [e.msg] : []));
}

const sequences = new WeakMap<Rooms, Map<string, number>>();

function sendBoard(rooms: Rooms, conn: string, update: string, seq?: number, generation = 0): Effect[] {
  const members = sequences.get(rooms) ?? new Map<string, number>();
  sequences.set(rooms, members);
  const next = seq ?? (members.get(conn) ?? 0) + 1;
  members.set(conn, next);
  return rooms.board(conn, { t: "board", seq: next, generation, update });
}

function join(rooms: Rooms, conn: string, resume: string | null = null, boardWriter?: string) {
  const r = rooms.join(conn, ROOM, conn.toUpperCase(), state, resume, resume !== null, boardWriter);
  const joined = sent(r.effects, conn).find((m) => m.t === "joined");
  if (!r.ok || joined?.t !== "joined") throw new Error("join failed");
  return joined;
}

function writeVarUint(out: number[], value: number): void {
  let n = value;
  while (n > 127) {
    out.push(0x80 | (n & 0x7f));
    n = Math.floor(n / 128);
  }
  out.push(n & 0x7f);
}

/** Hand-built Yjs v1 update containing a single GC (info 0) or Skip (info 10) struct. */
function rawStructUpdate(clientId: number, clock: number, info: 0 | 10, length: number): string {
  const bytes: number[] = [];
  writeVarUint(bytes, 1); // 1 client
  writeVarUint(bytes, 1); // 1 struct
  writeVarUint(bytes, clientId);
  writeVarUint(bytes, clock);
  bytes.push(info);
  writeVarUint(bytes, length);
  writeVarUint(bytes, 0); // empty delete set
  return toBase64(new Uint8Array(bytes));
}

/**
 * Hand-built Yjs v1 update that gives each clientId one valid Item section followed by an empty
 * section for the same clientId. Y.decodeUpdate sees every Item, while Y.applyUpdate keeps only
 * the trailing empty section and advances no clocks.
 */
function duplicateSectionUpdate(clientIds: number[]): string {
  const bytes: number[] = [];
  writeVarUint(bytes, clientIds.length * 2);
  for (const clientId of clientIds) {
    const doc = new Y.Doc();
    doc.clientID = clientId;
    let raw: Uint8Array = Uint8Array.of();
    doc.on("update", (u: Uint8Array) => { raw = u; });
    doc.getText("notes").insert(0, "a");
    doc.destroy();
    // Strip leading numClients (1 byte for 1) and trailing delete set (1 byte for 0).
    for (let i = 1; i < raw.length - 1; i++) bytes.push(raw[i]!);
    // Trailing empty section for the same clientId: 0 structs, clientId, clock 0.
    writeVarUint(bytes, 0);
    writeVarUint(bytes, clientId);
    writeVarUint(bytes, 0);
  }
  writeVarUint(bytes, 0); // empty delete set
  return toBase64(new Uint8Array(bytes));
}

function multiClientUpdate(clientIds: number[]): string {
  const parts: Uint8Array[] = [];
  for (const clientId of clientIds) {
    const doc = new Y.Doc();
    doc.clientID = clientId;
    doc.on("update", (u: Uint8Array) => parts.push(u));
    doc.getText("notes").insert(0, "x");
    doc.destroy();
  }
  return toBase64(Y.mergeUpdates(parts));
}

/** A client document, and the updates its edits produce, base64 as they'd travel. */
function client(from?: string) {
  const doc = new Y.Doc();
  if (from) Y.applyUpdate(doc, fromBase64(from)!);
  const updates: string[] = [];
  doc.on("update", (u: Uint8Array) => updates.push(toBase64(u)));
  return { doc, updates, notes: () => doc.getText("notes").toString() };
}

function boardText(board: string): string {
  return client(board).notes();
}

function row(id: string, fields: Record<string, unknown> = {}) {
  const map = new Y.Map();
  for (const [key, value] of Object.entries({ id, text: id, done: false, doneBy: null, by: "Ada", pos: "V", ...fields })) map.set(key, value);
  return map;
}

describe("board messages", () => {
  it("accepts a writer ID on join and rejects malformed IDs", () => {
    const join = { t: "join", room: ROOM, name: "Ada", resume: null, state };
    const boardWriter = "BBBBBBBBBBBBBBBBBBBBBB";
    expect(parseClientMessage(JSON.stringify({ ...join, boardWriter }))).toEqual({ ...join, boardWriter });
    expect(parseClientMessage(JSON.stringify({ ...join, boardWriter: "short" }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ ...join, boardVersion: BOARD_PROTOCOL_VERSION }))).toEqual({ ...join, boardVersion: BOARD_PROTOCOL_VERSION });
    for (const bad of [0, -1, 1.5, "2", null, Number.MAX_SAFE_INTEGER + 1]) {
      expect(parseClientMessage(JSON.stringify({ ...join, boardVersion: bad }))).toBeNull();
    }
  });

  it("accepts a base64 update up to the size limit", () => {
    const update = toBase64(new Uint8Array(MAX_BOARD_UPDATE_BYTES).fill(7));
    expect(parseClientMessage(JSON.stringify({ t: "board", seq: 7, generation: 0, update }))).toEqual({ t: "board", seq: 7, generation: 0, update });
  });

  it("rejects updates that are empty, too big, or not base64", () => {
    for (const update of ["", "not base64!", "AAA", 42, null, toBase64(new Uint8Array(MAX_BOARD_UPDATE_BYTES + 1))]) {
      expect(parseClientMessage(JSON.stringify({ t: "board", seq: 1, generation: 0, update }))).toBeNull();
    }
  });

  it("requires a non-negative safe integer generation", () => {
    for (const generation of [undefined, -1, 0.1, "1", Number.MAX_SAFE_INTEGER + 1]) {
      expect(parseClientMessage(JSON.stringify({ t: "board", seq: 1, generation, update: "AAA=" }))).toBeNull();
    }
  });

  it("keeps the previous frame limit for non-board messages", () => {
    const oversizedPing = JSON.stringify({ t: "ping", pad: "x".repeat(64 * 1024) });
    expect(parseClientMessage(oversizedPing)).toBeNull();
    const { rooms } = setup();
    expect(new SignalingSession(rooms, "a").receive(oversizedPing)).toEqual([
      { kind: "close", to: "a", reason: "message too large" },
    ]);
  });

  it("requires a positive safe integer sequence number for the reply", () => {
    for (const seq of [undefined, 0, -1, 0.1, "1", Number.MAX_SAFE_INTEGER + 1]) {
      expect(parseClientMessage(JSON.stringify({ t: "board", seq, generation: 0, update: "AAA=" }))).toBeNull();
    }
  });
});

describe("Rooms board", () => {
  it("starts every room with an empty board and names its epoch in joined", () => {
    const { rooms } = setup();
    const a = join(rooms, "a");
    const b = join(rooms, "b");
    expect(boardText(a.board)).toBe("");
    expect(a.boardEpoch).toEqual(expect.any(String));
    expect(b.boardEpoch).toBe(a.boardEpoch);
  });

  it("relays an update to everyone else, unchanged, and keeps it for later arrivals", () => {
    const { rooms } = setup();
    join(rooms, "a");
    join(rooms, "b");
    const ada = client();
    ada.doc.getText("notes").insert(0, "bring snacks");
    const effects = sendBoard(rooms, "a", ada.updates[0]!);
    expect(sent(effects, "a")).toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);
    expect(sent(effects, "b")).toEqual([{ t: "board", update: ada.updates[0] }]);
    expect(boardText(join(rooms, "c").board)).toBe("bring snacks");
  });

  it("acknowledges a retried sequence without applying or relaying it again", () => {
    const { rooms } = setup();
    const a = join(rooms, "a");
    join(rooms, "b");
    const ada = client(a.board);
    const notes = ada.doc.getText("notes");
    notes.insert(0, "accepted");
    sendBoard(rooms, "a", ada.updates[0]!, 1);
    notes.insert(notes.length, " rejected duplicate");
    const retry = sendBoard(rooms, "a", ada.updates[1]!, 1);
    expect(sent(retry, "a")).toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);
    expect(sent(retry, "b")).toEqual([]);
    expect(boardText(join(rooms, "c").board)).toBe("accepted");
  });

  it("returns the current generation and receipt for an already accepted old-generation packet", () => {
    const { rooms } = setup();
    join(rooms, "a");
    const tab = client();
    tab.doc.getArray("items").push([row("one", { pos: "V".repeat(200) })]);
    const update = tab.updates[0]!;
    sendBoard(rooms, "a", update, 1);
    const stale = sent(sendBoard(rooms, "a", update, 1), "a");
    expect(stale).toMatchObject([{
      t: "board-reply", code: "board_stale", seq: 1, generation: 1, settled: { code: "ok", seq: 1, generation: 0 },
    }]);
    join(rooms, "b");
    expect(sent(sendBoard(rooms, "b", update, 1), "b")).toMatchObject([{
      t: "board-reply", code: "board_stale", seq: 1, generation: 1, settled: null,
    }]);
  });

  it("merges edits two people made at once", () => {
    const { rooms } = setup();
    const a = join(rooms, "a");
    const b = join(rooms, "b");
    const ada = client(a.board);
    const bo = client(b.board);
    ada.doc.getText("notes").insert(0, "left ");
    bo.doc.getText("notes").insert(0, "right");
    sendBoard(rooms, "a", ada.updates[0]!);
    sendBoard(rooms, "b", bo.updates[0]!);
    const text = boardText(join(rooms, "c").board);
    expect(text).toContain("left ");
    expect(text).toContain("right");
  });

  it("refuses a malformed update without touching the board or telling anyone", () => {
    const { rooms } = setup();
    join(rooms, "a");
    join(rooms, "b");
    const ada = client();
    ada.doc.getText("notes").insert(0, "kept");
    sendBoard(rooms, "a", ada.updates[0]!);
    const effects = sendBoard(rooms, "a", toBase64(new TextEncoder().encode("definitely not a yjs update")));
    expect(sent(effects, "a")).toMatchObject([{ t: "board-reply", code: "board_invalid", message: expect.any(String), board: expect.any(String) }]);
    expect(sent(effects, "b")).toEqual([]);
    expect(boardText(join(rooms, "c").board)).toBe("kept");
  });

  it("compacts long keys and preserves the order and content of existing rows", () => {
    const { rooms } = setup();
    const first = join(rooms, "a");
    const ada = client();
    ada.doc.getArray("items").push([row("two", { pos: "V".repeat(200) }), row("one", { pos: "A" })]);
    expect(sent(sendBoard(rooms, "a", ada.updates[0]!), "a")).toMatchObject([
      { t: "board-snapshot", generation: 1, settled: { seq: 1, generation: 0, code: "ok" } },
    ]);
    const next = join(rooms, "b");
    expect(next.boardEpoch).toBe(first.boardEpoch);
    expect(next.boardGeneration).toBe(1);
    expect(client(next.board).doc.getArray("items").toJSON()).toEqual([
      { id: "one", text: "one", done: false, doneBy: null, by: "Ada", pos: "00w" },
      { id: "two", text: "two", done: false, doneBy: null, by: "Ada", pos: "01s" },
    ]);
    expect(fromBase64(next.board)!.byteLength).toBeLessThan(MAX_BOARD_STATE_BYTES);
  });

  it.each(["items", "notes"] as const)("rejects a concurrent addition that exceeds the %s limit", (kind) => {
    const { rooms } = setup();
    join(rooms, "seed");
    const seed = client();
    if (kind === "items") {
      for (let i = 0; i < MAX_BOARD_ITEMS - 1; i += 30) {
        const count = Math.min(30, MAX_BOARD_ITEMS - 1 - i);
        seed.doc.getArray("items").push(Array.from({ length: count }, (_, j) => row(`item-${i + j}`)));
      }
    } else {
      seed.doc.getText("notes").insert(0, "x".repeat(10_000));
      seed.doc.getText("notes").insert(10_000, "x".repeat(9000));
    }
    let seedSeq = 1;
    for (const update of seed.updates) sendBoard(rooms, "seed", update, seedSeq++);
    const ada = client(join(rooms, "a").board);
    const bo = client(join(rooms, "b").board);
    for (const [name, tab] of [["a", ada], ["b", bo]] as const) {
      if (kind === "items") tab.doc.getArray("items").push([row(name)]);
      else tab.doc.getText("notes").insert(0, name.repeat(1000));
    }
    sendBoard(rooms, "a", ada.updates[0]!);
    const rejected = sendBoard(rooms, "b", bo.updates[0]!);
    expect(sent(rejected, "b")).toMatchObject([{ t: "board-reply", code: "board_full", message: expect.any(String), board: expect.any(String) }]);
    expect(sent(rejected, "a")).toEqual([]);
    rooms.leave("seed");
    const board = client(join(rooms, "c").board);
    if (kind === "items") expect(board.doc.getArray("items").length).toBe(MAX_BOARD_ITEMS);
    else expect(board.notes()).toBe("a".repeat(1000) + "x".repeat(MAX_NOTES - 1000));
  });

  it.each<[string, (doc: Y.Doc) => void]>([
    ["an extra root", (doc) => doc.getArray("extra").push(["value"])],
    ["map fields on the items root", (doc) => doc.getMap("items").set("hidden", "value")],
    ["array values on the notes root", (doc) => doc.getArray("notes").push(["value"])],
    ["note embeds", (doc) => doc.getText("notes").insertEmbed(0, { hidden: true })],
    ["note formatting", (doc) => doc.getText("notes").insert(0, "formatted", { bold: true })],
    ["non-map rows", (doc) => doc.getArray("items").push([{ text: "not a Y.Map" }])],
    ["unexpected fields", (doc) => doc.getArray("items").push([row("one", { hidden: true })])],
    ["wrong field types", (doc) => doc.getArray("items").push([row("one", { done: "true" })])],
    ["nested values", (doc) => doc.getArray("items").push([row("one", { text: new Y.Text("nested") })])],
    ["duplicate IDs", (doc) => doc.getArray("items").push([row("same"), row("same")])],
  ])("rejects %s without relaying or changing the snapshot", (_label, edit) => {
    const { rooms } = setup();
    const a = join(rooms, "a");
    join(rooms, "b");
    const ada = client();
    edit(ada.doc);
    const rejected = sendBoard(rooms, "a", ada.updates[0]!);
    expect(sent(rejected, "a")).toMatchObject([{ t: "board-reply", code: "board_invalid", message: expect.any(String), board: expect.any(String) }]);
    expect(sent(rejected, "b")).toEqual([]);
    expect(join(rooms, "c").board).toBe(a.board);
  });

  it("refuses a row whose text exceeds the limit", () => {
    const { rooms } = setup();
    join(rooms, "a");
    const ada = client();
    ada.doc.getArray("items").push([row("one", { text: "x".repeat(201) })]);
    expect(sent(sendBoard(rooms, "a", ada.updates[0]!), "a")).toMatchObject([{ t: "board-reply", code: "board_full", message: expect.any(String), board: expect.any(String) }]);
  });

  it.each(["insert", "delete"])("refuses an update with an unintegrated %s dependency", (kind) => {
    const { rooms } = setup();
    const a = join(rooms, "a");
    join(rooms, "b");
    const ada = client();
    const notes = ada.doc.getText("notes");
    notes.insert(0, "missing");
    if (kind === "insert") notes.insert(notes.length, " later");
    else notes.delete(0, notes.length);
    const rejected = sendBoard(rooms, "a", ada.updates[1]!);
    expect(sent(rejected, "a")).toMatchObject([{ t: "board-reply", code: "board_invalid", message: expect.any(String), board: expect.any(String) }]);
    expect(sent(rejected, "b")).toEqual([]);
    expect(join(rooms, "c").board).toBe(a.board);
  });

  it("limits each member to a burst of 30 updates, refilled at ten a second", () => {
    const { rooms, now } = setup();
    join(rooms, "a");
    join(rooms, "b");
    const ada = client();
    const send = () => {
      ada.doc.getText("notes").insert(0, "a");
      return sendBoard(rooms, "a", ada.updates.at(-1)!);
    };
    for (let i = 0; i < 30; i++) expect(sent(send(), "b")).toHaveLength(1);
    const refused = send();
    expect(sent(refused, "a")).toEqual([{ t: "board-reply", seq: 31, code: "board_slow_down" }]);
    expect(sent(refused, "b")).toEqual([]);
    now.t += 100;
    expect(sent(sendBoard(rooms, "a", ada.updates.at(-1)!), "b")).toHaveLength(1);
  });

  it("charges a token for each started 16 KiB", () => {
    const { rooms, now } = setup();
    join(rooms, "a");
    const ada = client();
    const note = ada.doc.getText("notes");
    const send = () => sendBoard(rooms, "a", toBase64(Y.mergeUpdates(ada.updates.splice(0).map((update) => fromBase64(update)!))));
    for (let i = 0; i < 7; i++) {
      if (note.length) note.delete(0, note.length);
      note.insert(0, "字".repeat(MAX_NOTES));
      expect(fromBase64(ada.updates.at(-1)!)!.byteLength).toBeGreaterThan(3 * BOARD_TOKEN_BYTES);
      expect(sent(send(), "a")).toMatchObject([{ code: "ok" }]);
    }
    note.delete(0, note.length);
    note.insert(0, "音".repeat(MAX_NOTES));
    const update = toBase64(Y.mergeUpdates(ada.updates.map((update) => fromBase64(update)!)));
    expect(sent(sendBoard(rooms, "a", update, 8), "a")).toMatchObject([{ code: "board_slow_down" }]);
    now.t += 200;
    expect(sent(sendBoard(rooms, "a", update, 8), "a")).toMatchObject([{ code: "ok" }]);
  });

  it("keeps a dropped member's rate limit when they come back", () => {
    const { rooms } = setup();
    const a = join(rooms, "a");
    join(rooms, "b");
    const ada = client();
    for (let i = 0; i < 30; i++) {
      ada.doc.getText("notes").insert(0, "a");
      sendBoard(rooms, "a", ada.updates.at(-1)!);
    }
    rooms.leave("a");
    join(rooms, "a2", a.resume);
    ada.doc.getText("notes").insert(0, "a");
    expect(sent(sendBoard(rooms, "a2", ada.updates.at(-1)!, 31), "a2")).toEqual([{ t: "board-reply", seq: 31, code: "board_slow_down" }]);
  });

  it("keeps rate-limit state when the same socket rejoins with resume null", () => {
    const { rooms } = setup();
    join(rooms, "a");
    join(rooms, "b");
    const ada = client();
    for (let i = 0; i < 30; i++) {
      ada.doc.getText("notes").insert(0, "a");
      expect(sent(sendBoard(rooms, "a", ada.updates.at(-1)!), "a")).toEqual([{ t: "board-reply", seq: i + 1, code: "ok" }]);
    }
    // Rejoin on the same socket without a resume token: bucket must stay empty.
    join(rooms, "a", null);
    ada.doc.getText("notes").insert(0, "a");
    expect(sent(sendBoard(rooms, "a", ada.updates.at(-1)!, 31), "a")).toEqual([{ t: "board-reply", seq: 31, code: "board_slow_down" }]);
  });

  it("caps compactions per room even across repeated rejoins with resume null", () => {
    const { rooms, now } = setup();
    join(rooms, "keeper");
    let generation = 0;
    const compactOnce = (conn: string, seq: number, id: string) => {
      const tab = client();
      tab.doc.getArray("items").push([row(id, { pos: "V".repeat(BOARD_COMPACT_POSITION) })]);
      return sendBoard(rooms, conn, tab.updates[0]!, seq, generation);
    };
    for (let i = 0; i < BOARD_COMPACT_BURST; i++) {
      const conn = `spam-${i}`;
      join(rooms, conn, null);
      const reply = sent(compactOnce(conn, 1, `r-${i}`), conn);
      expect(reply).toMatchObject([{ t: "board-snapshot", generation: ++generation }]);
      rooms.leave(conn, true);
    }
    join(rooms, "spam-over", null);
    expect(sent(compactOnce("spam-over", 1, "r-over"), "spam-over")).toEqual([{ t: "board-reply", seq: 1, code: "board_slow_down" }]);
    now.t += BOARD_COMPACT_REFILL_MS;
    expect(sent(compactOnce("spam-over", 1, "r-after"), "spam-over")).toMatchObject([{ t: "board-snapshot", generation: ++generation }]);
  });

  it("enforces a room-wide board token budget across fresh sockets", () => {
    const { rooms } = setup();
    join(rooms, "keeper");
    let accepted = 0;
    let slowed = 0;
    for (let i = 0; i < BOARD_ROOM_BURST + 5; i++) {
      const conn = `sock-${i}`;
      join(rooms, conn, null);
      const reply = sent(sendBoard(rooms, conn, "AAA=", 1), conn)[0];
      if (reply?.t === "board-reply" && reply.code === "ok") accepted++;
      if (reply?.t === "board-reply" && reply.code === "board_slow_down") slowed++;
      rooms.leave(conn, true);
    }
    expect(accepted).toBe(BOARD_ROOM_BURST);
    expect(slowed).toBe(5);
  });

  it("wipes the board when the room empties, and gives the next room at the invite a new epoch", () => {
    const { rooms } = setup();
    const first = join(rooms, "a");
    const ada = client();
    ada.doc.getText("notes").insert(0, "gone soon");
    sendBoard(rooms, "a", ada.updates[0]!);
    rooms.leave("a");
    const next = join(rooms, "b");
    expect(boardText(next.board)).toBe("");
    expect(next.boardEpoch).not.toBe(first.boardEpoch);
  });

  it("keeps the board and epoch for a member who drops while friends stay", () => {
    const { rooms } = setup();
    const a = join(rooms, "a");
    join(rooms, "b");
    const ada = client();
    ada.doc.getText("notes").insert(0, "still here");
    sendBoard(rooms, "a", ada.updates[0]!);
    rooms.leave("a");
    const back = join(rooms, "a2", a.resume);
    expect(boardText(back.board)).toBe("still here");
    expect(back.boardEpoch).toBe(a.boardEpoch);
  });

  it("asks someone who isn't in a room to join first", () => {
    const { rooms } = setup();
    expect(sent(sendBoard(rooms, "x", client().updates[0] ?? "AAAA"), "x")).toEqual([{ t: "error", code: "not_joined", message: expect.any(String) }]);
  });

  it("reaches the room through a signaling session", () => {
    const { rooms } = setup();
    join(rooms, "a");
    join(rooms, "b");
    const ada = client();
    ada.doc.getText("notes").insert(0, "字".repeat(MAX_NOTES));
    const effects = new SignalingSession(rooms, "a", ROOM).receive(JSON.stringify({ t: "board", seq: 42, generation: 0, update: ada.updates[0] }));
    expect(sent(effects, "b")).toEqual([{ t: "board", update: ada.updates[0] }]);
    expect(sent(effects, "a")).toEqual([{ t: "board-reply", seq: 42, code: "ok" }]);
  });

  it("refuses GC and Skip structs and protects each writer's Yjs clientID", () => {
    const { rooms } = setup();
    const adaWriter = "AAAAAAAAAAAAAAAAAAAA01";
    const boWriter = "AAAAAAAAAAAAAAAAAAAA02";
    join(rooms, "a", null, adaWriter);
    join(rooms, "b", null, boWriter);
    const ada = client();
    ada.doc.getText("notes").insert(0, "hello");
    expect(sent(sendBoard(rooms, "a", ada.updates[0]!, 1), "a")).toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);

    // Bo crafts a GC struct of length 1,000,000 at Ada's clientID and next clock.
    const gcAttack = rawStructUpdate(ada.doc.clientID, 5, 0, 1_000_000);
    const gcReply = sendBoard(rooms, "b", gcAttack, 1);
    expect(sent(gcReply, "b")).toMatchObject([{ t: "board-reply", seq: 1, code: "board_invalid" }]);
    expect(sent(gcReply, "a")).toEqual([]);

    // Bo also can't send a normal Item struct under Ada's clientID.
    const spoof = new Y.Doc();
    Y.applyUpdate(spoof, fromBase64(ada.updates[0]!)!);
    spoof.clientID = ada.doc.clientID;
    let spoofUpdate = "";
    spoof.on("update", (u: Uint8Array) => { spoofUpdate = toBase64(u); });
    spoof.getText("notes").insert(5, " spoofed");
    expect(sent(sendBoard(rooms, "b", spoofUpdate, 2), "b")).toMatchObject([{ t: "board-reply", seq: 2, code: "board_invalid" }]);
    spoof.destroy();

    // GC and Skip structs are refused even under an unowned clientID.
    expect(sent(sendBoard(rooms, "b", rawStructUpdate(999_991, 0, 0, 10), 3), "b")).toMatchObject([{ t: "board-reply", seq: 3, code: "board_invalid" }]);
    expect(sent(sendBoard(rooms, "b", rawStructUpdate(999_992, 0, 10, 10), 4), "b")).toMatchObject([{ t: "board-reply", seq: 4, code: "board_invalid" }]);

    // Ada's next edit still succeeds and reaches Bo.
    ada.doc.getText("notes").insert(5, " world");
    const adaNext = sendBoard(rooms, "a", ada.updates[1]!, 2);
    expect(sent(adaNext, "a")).toEqual([{ t: "board-reply", seq: 2, code: "ok" }]);
    expect(sent(adaNext, "b")).toEqual([{ t: "board", update: ada.updates[1] }]);
    expect(boardText(join(rooms, "c").board)).toBe("hello world");
  });

  it("allows deleting another writer's items and keeps ownership across reconnects and compaction", () => {
    const { rooms } = setup();
    const adaWriter = "AAAAAAAAAAAAAAAAAAAA03";
    const boWriter = "AAAAAAAAAAAAAAAAAAAA04";
    const aJoin = join(rooms, "a", null, adaWriter);
    const bJoin = join(rooms, "b", null, boWriter);
    const ada = client(aJoin.board);
    ada.doc.getArray("items").push([row("one", { text: "Ada's item" })]);
    expect(sent(sendBoard(rooms, "a", ada.updates[0]!, 1), "a")).toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);

    // Bo can delete Ada's item (DeleteSet only, no structs under Ada's clientID).
    const bo = client(bJoin.board);
    Y.applyUpdate(bo.doc, fromBase64(ada.updates[0]!)!);
    bo.updates.length = 0;
    bo.doc.getArray("items").delete(0, 1);
    expect(sent(sendBoard(rooms, "b", bo.updates[0]!, 1), "b")).toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);
    expect(client(join(rooms, "c").board).doc.getArray("items").length).toBe(0);

    // Ada reconnects on a new socket with the same writerId and still owns her clientID.
    rooms.leave("a");
    join(rooms, "a2", null, adaWriter);
    ada.doc.getText("notes").insert(0, "still ada");
    expect(sent(sendBoard(rooms, "a2", ada.updates[1]!, 2), "a2")).toEqual([{ t: "board-reply", seq: 2, code: "ok" }]);

    // Compaction resets clientID ownership (and reserves the server's compacted clientID).
    const oldClient = ada.doc.clientID;
    const compactor = client();
    compactor.doc.getArray("items").push([row("two", { pos: "V".repeat(BOARD_COMPACT_POSITION) })]);
    const compacted = sent(sendBoard(rooms, "b", compactor.updates[0]!, 2), "b")[0];
    expect(compacted).toMatchObject({ t: "board-snapshot", generation: 1 });
    if (compacted?.t !== "board-snapshot") throw new Error("expected snapshot");

    // In generation 1, Bo can claim a fresh doc even if its random clientID matches Ada's old one.
    const boGen1 = new Y.Doc();
    boGen1.clientID = oldClient;
    Y.applyUpdate(boGen1, fromBase64(compacted.board)!);
    let boGen1Update = "";
    boGen1.on("update", (u: Uint8Array) => { boGen1Update = toBase64(u); });
    boGen1.getText("notes").insert(0, "gen1 ");
    expect(sent(sendBoard(rooms, "b", boGen1Update, 3, 1), "b")).toEqual([{ t: "board-reply", seq: 3, code: "ok" }]);
    boGen1.destroy();
  });

  it("ignores phantom clientIDs in duplicate-section updates, caps new clientIDs per update, and compacts at the owner cap", () => {
    const { rooms, now } = setup();
    const adaWriter = "AAAAAAAAAAAAAAAAAAAA05";
    const boWriter = "AAAAAAAAAAAAAAAAAAAA06";
    join(rooms, "a", null, adaWriter);
    join(rooms, "b", null, boWriter);

    // 1. A duplicate-section flood naming many clientIDs is refused with board_invalid.
    const floodIds = Array.from({ length: 50 }, (_, i) => 10_000 + i);
    expect(sent(sendBoard(rooms, "a", duplicateSectionUpdate(floodIds), 1), "a")).toMatchObject([
      { t: "board-reply", seq: 1, code: "board_invalid" },
    ]);

    // 2. Even a small duplicate-section update (<= MAX_BOARD_NEW_CLIENTS) must not claim ownership
    //    because no client clock grew in the doc's state vector: Bo can still claim those IDs.
    sendBoard(rooms, "a", duplicateSectionUpdate([20_001, 20_002]), 2);
    expect(sent(sendBoard(rooms, "b", multiClientUpdate([20_001, 20_002]), 1), "b")).toEqual([
      { t: "board-reply", seq: 1, code: "ok" },
    ]);

    // 3. A legitimate writer spanning up to MAX_BOARD_NEW_CLIENTS (e.g. old + new staging IDs after rebase)
    //    is accepted, while exceeding MAX_BOARD_NEW_CLIENTS in one update is refused.
    const rebaseIds = Array.from({ length: MAX_BOARD_NEW_CLIENTS }, (_, i) => 30_000 + i);
    expect(sent(sendBoard(rooms, "a", multiClientUpdate(rebaseIds), 3), "a")).toEqual([
      { t: "board-reply", seq: 3, code: "ok" },
    ]);
    const tooManyIds = Array.from({ length: MAX_BOARD_NEW_CLIENTS + 1 }, (_, i) => 31_000 + i);
    expect(sent(sendBoard(rooms, "a", multiClientUpdate(tooManyIds), 4), "a")).toMatchObject([
      { t: "board-reply", seq: 4, code: "board_invalid" },
    ]);

    // 4. Hard cap at MAX_BOARD_OWNERS: filling to the cap stays on generation 0, and the next new
    //    clientID triggers compaction (generation 1) and resets owners.
    const existingOwners = 2 + MAX_BOARD_NEW_CLIENTS;
    let nextClient = 40_000;
    let seq = 5;
    let remaining = MAX_BOARD_OWNERS - existingOwners;
    while (remaining > 0) {
      const batchSize = Math.min(MAX_BOARD_NEW_CLIENTS, remaining);
      const ids = Array.from({ length: batchSize }, () => nextClient++);
      now.t += 1_000;
      const reply = sent(sendBoard(rooms, "a", multiClientUpdate(ids), seq++), "a");
      expect(reply).toEqual([{ t: "board-reply", seq: seq - 1, code: "ok" }]);
      remaining -= batchSize;
    }

    // One more new clientID pushes past MAX_BOARD_OWNERS -> triggers compaction to generation 1.
    now.t += 1_000;
    const compacted = sent(sendBoard(rooms, "a", multiClientUpdate([nextClient++]), seq++), "a");
    expect(compacted).toMatchObject([{ t: "board-snapshot", generation: 1 }]);

    // After compaction reset owners, Bo can claim a clientID that Ada previously owned in generation 0.
    expect(sent(sendBoard(rooms, "b", multiClientUpdate([30_000]), 2, 1), "b")).toEqual([
      { t: "board-reply", seq: 2, code: "ok" },
    ]);
  });

  it("does not compact a large live board on every edit once compacted size exceeds 192 KiB", () => {
    const { rooms, now } = setup();
    const secretOf = (who: string) => `${who}${"_".repeat(22)}`.slice(0, 22);
    const aJoin = rooms.join("a", ROOM, "Ada", state, null, false, undefined, secretOf("ada"));
    if (!aJoin.ok) throw new Error("join failed");
    const ada = client();
    // Build a valid live board whose compacted size exceeds BOARD_COMPACT_BYTES (192 KiB):
    // 20,000 3-byte notes (~60 KiB) + 100 3-byte items (~60 KiB) + 10 votes with 6 options & ballots (~80+ KiB).
    let gen = 0;
    let seq = 1;
    ada.doc.getText("notes").insert(0, "字".repeat(MAX_NOTES - 50));
    expect(sent(sendBoard(rooms, "a", ada.updates.pop()!, seq++, gen), "a")).toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);
    for (let i = 0; i < MAX_BOARD_ITEMS; i += 30) {
      now.t += 2_000;
      const count = Math.min(30, MAX_BOARD_ITEMS - i);
      ada.doc.getArray("items").push(Array.from({ length: count }, (_, j) => row(`item-${i + j}`, { text: "行".repeat(MAX_ITEM_TEXT), by: "Ada" })));
      expect(sent(sendBoard(rooms, "a", ada.updates.pop()!, seq++, gen), "a")).toEqual([{ t: "board-reply", seq: seq - 1, code: "ok" }]);
    }
    now.t += 2_000;

    // Add 10 votes with 6 long multi-byte options each.
    const adaKey = voterKey(ROOM, secretOf("ada"));
    const options = Array.from({ length: MAX_VOTE_OPTIONS }, (_, o) => ({ id: `opt${o}`, text: "選".repeat(MAX_VOTE_OPTION) }));
    for (let v = 0; v < MAX_VOTES; v++) {
      const vote = new Y.Map<unknown>();
      for (const [k, val] of Object.entries({
        id: `vote-${v}`, question: "問".repeat(MAX_VOTE_QUESTION), options, creator: adaKey, by: "Ada", closed: false, closedBy: null,
      })) vote.set(k, val);
      ada.doc.getArray("votes").push([vote]);
    }
    now.t += 2_000;
    const voteReply = sent(sendBoard(rooms, "a", ada.updates.splice(0).reduce((a, b) => toBase64(Y.mergeUpdates([fromBase64(a)!, fromBase64(b)!]))), seq++, gen), "a")[0];
    if (voteReply?.t === "board-snapshot") {
      gen = voteReply.generation;
      ada.doc.destroy();
      const fresh = client(voteReply.board);
      ada.doc = fresh.doc;
      ada.updates.length = 0;
      ada.doc.on("update", (u: Uint8Array) => ada.updates.push(toBase64(u)));
    }

    // Add voters with long multi-byte names across the 10 votes so live compacted bytes exceed BOARD_COMPACT_BYTES.
    // Close votes after adding enough ballots so ballots stay frozen even under leaving-withdraws-vote.
    let compactedAt: number | null = null;
    for (let vIdx = 0; vIdx < 60; vIdx++) {
      const name = `名${vIdx}`.padEnd(32, "漢");
      const conn = `voter-${vIdx}`;
      const r = rooms.join(conn, ROOM, name, state, null, false, undefined, secretOf(conn));
      if (!r.ok) throw new Error("voter join failed");
      const joined = sent(r.effects, conn).find((m) => m.t === "joined");
      if (joined?.t !== "joined") throw new Error("missing joined");
      const vTab = client(joined.board);
      const vk = voterKey(ROOM, secretOf(conn));
      vTab.doc.transact(() => {
        for (const vote of vTab.doc.getArray<Y.Map<unknown>>("votes").toArray()) {
          vote.set(BALLOT_PREFIX + vk, { option: "opt0", name, ver: "ver123456789" });
        }
      });
      now.t += 200;
      const effects = rooms.board(conn, { t: "board", seq: 1, generation: joined.boardGeneration, update: vTab.updates[0]! });
      const msg = sent(effects, conn)[0];
      if (msg?.t === "board-snapshot") {
        gen = msg.generation;
        compactedAt = fromBase64(msg.board)!.byteLength;
      }
      rooms.leave(conn, false);
      if (compactedAt !== null && compactedAt > BOARD_COMPACT_BYTES) break;
    }
    expect(compactedAt).not.toBeNull();
    expect(compactedAt!).toBeGreaterThan(BOARD_COMPACT_BYTES);
    expect(compactedAt!).toBeLessThan(MAX_BOARD_STATE_BYTES);

    // Freeze all votes so closed ballots remain live indefinitely.
    const closer = rooms.join("closer", ROOM, "Ada", state, null, false, undefined, secretOf("ada"));
    if (!closer.ok) throw new Error("closer join failed");
    const closerJoined = sent(closer.effects, "closer").find((m) => m.t === "joined");
    if (closerJoined?.t !== "joined") throw new Error("missing joined");
    const closerTab = client(closerJoined.board);
    closerTab.doc.transact(() => {
      for (const vote of closerTab.doc.getArray<Y.Map<unknown>>("votes").toArray()) {
        vote.set("closed", true);
        vote.set("closedBy", "Ada");
      }
    });
    now.t += 2_000;
    const closeMsg = sent(rooms.board("closer", { t: "board", seq: 1, generation: closerJoined.boardGeneration, update: closerTab.updates[0]! }), "closer")[0];
    expect(closeMsg).toMatchObject({ code: "ok" });
    rooms.leave("closer", true);

    // Join a fresh editor on the compacted generation (> 192 KiB live) and make more than BOARD_COMPACT_BURST
    // consecutive small edits at the same timestamp: none should trigger compaction or board_slow_down.
    const editorJoin = rooms.join("editor", ROOM, "Editor", state, null);
    if (!editorJoin.ok) throw new Error("editor join failed");
    const editorJoined = sent(editorJoin.effects, "editor").find((m) => m.t === "joined");
    if (editorJoined?.t !== "joined") throw new Error("missing joined");
    const editor = client(editorJoined.board);
    const startGen = editorJoined.boardGeneration;

    for (let i = 0; i < BOARD_COMPACT_BURST + 4; i++) {
      editor.doc.getText("notes").insert(0, "a");
      const reply = sent(rooms.board("editor", { t: "board", seq: i + 1, generation: startGen, update: editor.updates.pop()! }), "editor");
      expect(reply).toEqual([{ t: "board-reply", seq: i + 1, code: "ok" }]);
    }

    // Once accumulated history exceeds compactedBytes + BOARD_COMPACT_GROWTH_BYTES (or hard cap), compaction triggers again.
    let reCompacted = false;
    let editorSeq = BOARD_COMPACT_BURST + 5;
    let offset = 0;
    for (let i = 0; i < 60 && !reCompacted; i++) {
      now.t += 2_000;
      const notes = editor.doc.getText("notes");
      editor.doc.transact(() => {
        for (let k = 0; k < 120; k++) {
          const at = (offset++ * 2) % (notes.length - 1);
          notes.delete(at, 1);
          notes.insert(at, "音");
        }
      });
      const update = toBase64(Y.mergeUpdates(editor.updates.splice(0).map((u) => fromBase64(u)!)));
      const reply = sent(rooms.board("editor", { t: "board", seq: editorSeq++, generation: startGen, update }), "editor")[0];
      if (reply?.t === "board-snapshot") {
        expect(reply.generation).toBe(startGen + 1);
        reCompacted = true;
      } else {
        expect(reply).toMatchObject({ t: "board-reply", code: "ok" });
      }
    }
    expect(reCompacted).toBe(true);
    expect(BOARD_COMPACT_GROWTH_BYTES).toBeGreaterThan(0);
  });

  it("refuses edits targeting already-deleted checklist rows and votes, while allowing duplicate removals", () => {
    const { rooms } = setup();
    const secretOf = (who: string) => `${who}${"_".repeat(22)}`.slice(0, 22);
    const aJoin = rooms.join("a", ROOM, "Ada", state, null, false, undefined, secretOf("ada"));
    const bJoin = rooms.join("b", ROOM, "Ben", state, null, false, undefined, secretOf("ben"));
    if (!aJoin.ok || !bJoin.ok) throw new Error("join failed");

    const ada = client();
    const adaKey = voterKey(ROOM, secretOf("ada"));
    const vote = new Y.Map<unknown>();
    for (const [k, v] of Object.entries({
      id: "v-del", question: "Q?", options: [{ id: "a", text: "A" }, { id: "b", text: "B" }],
      creator: adaKey, by: "Ada", closed: false, closedBy: null,
    })) vote.set(k, v);
    ada.doc.transact(() => {
      ada.doc.getArray("items").push([row("r-del", { text: "Original" })]);
      ada.doc.getArray("votes").push([vote]);
    });
    expect(sent(sendBoard(rooms, "a", ada.updates.pop()!, 1, 0), "a")).toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);

    // Ben gets the board, then Ada removes both the row and the vote.
    const ben = client(sent(rooms.join("probe", ROOM, "Probe", state, null).effects, "probe").find((m) => m.t === "joined")!.board);
    rooms.leave("probe", true);
    ada.doc.transact(() => {
      ada.doc.getArray("items").delete(0, 1);
      ada.doc.getArray("votes").delete(0, 1);
    });
    expect(sent(sendBoard(rooms, "a", ada.updates.pop()!, 2, 0), "a")).toEqual([{ t: "board-reply", seq: 2, code: "ok" }]);

    // Ben's edit to the deleted row is refused.
    const benRow = client(toBase64(Y.encodeStateAsUpdate(ben.doc)));
    benRow.doc.getArray<Y.Map<unknown>>("items").get(0).set("text", "Rewritten");
    expect(sent(sendBoard(rooms, "b", benRow.updates.pop()!, 1, 0), "b")).toMatchObject([
      { t: "board-reply", code: "board_invalid", message: "That checklist item was removed." },
    ]);

    // Ben's ballot on the deleted vote is refused.
    const benVote = client(toBase64(Y.encodeStateAsUpdate(ben.doc)));
    benVote.doc.getArray<Y.Map<unknown>>("votes").get(0).set(BALLOT_PREFIX + voterKey(ROOM, secretOf("ben")), { option: "a", name: "Ben", ver: "ver123456789" });
    expect(sent(sendBoard(rooms, "b", benVote.updates.pop()!, 2, 0), "b")).toMatchObject([
      { t: "board-reply", code: "board_invalid", message: "That vote was removed." },
    ]);

    // Concurrent deletion of the already-deleted row is still accepted.
    ben.doc.getArray("items").delete(0, 1);
    expect(sent(sendBoard(rooms, "b", ben.updates.pop()!, 3, 0), "b")).toEqual([{ t: "board-reply", seq: 3, code: "ok" }]);
  });

  it("refuses crafted updates with excessive structs or delete ranges well under 100 ms", () => {
    const { rooms, now } = setup();
    join(rooms, "a");
    join(rooms, "b");

    // Seed 20,000 characters in notes so a pathological empty-origin flood would stall Y.applyUpdate.
    const ada = client();
    ada.doc.getText("notes").insert(0, "a".repeat(MAX_NOTES));
    expect(sent(sendBoard(rooms, "a", ada.updates.pop()!, 1, 0), "a")).toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);

    // Craft 20,000 one-char inserts with empty left/right origins (previously stalled ~22 s).
    const varUint = (out: number[], n: number) => {
      while (n > 127) { out.push((n & 127) | 128); n = Math.floor(n / 128); }
      out.push(n);
    };
    const emptyOriginFlood = (clientId: number, count: number): string => {
      const out: number[] = [];
      varUint(out, 1);
      varUint(out, count);
      varUint(out, clientId);
      varUint(out, 0);
      for (let i = 0; i < count; i++) {
        out.push(4); // ContentString, no left/right origin
        varUint(out, 1); // named root
        out.push(5, 110, 111, 116, 101, 115); // "notes"
        out.push(1, 120); // "x"
      }
      varUint(out, 0);
      return toBase64(new Uint8Array(out));
    };

    const structBomb = emptyOriginFlood(777_001, 20_000);
    const t0 = performance.now();
    const structReply = sent(sendBoard(rooms, "b", structBomb, 1, 0), "b")[0];
    const structMs = performance.now() - t0;
    expect(structReply).toMatchObject({ t: "board-reply", seq: 1, code: "board_invalid" });
    expect(structMs).toBeLessThan(100);

    // Craft an update with excessive delete ranges (would stall quadratic DeleteSet scans).
    const deleteRangeBomb = (clientId: number, ranges: number): string => {
      const out: number[] = [];
      varUint(out, 0); // 0 struct clients
      varUint(out, 1); // 1 ds client
      varUint(out, clientId);
      varUint(out, ranges);
      for (let i = 0; i < ranges; i++) {
        varUint(out, i * 2);
        varUint(out, 1);
      }
      return toBase64(new Uint8Array(out));
    };

    now.t += 5_000;
    const dsBomb = deleteRangeBomb(777_002, MAX_BOARD_UPDATE_DELETE_RANGES + 10_000);
    const t1 = performance.now();
    const dsReply = sent(sendBoard(rooms, "b", dsBomb, 2, 0), "b")[0];
    const dsMs = performance.now() - t1;
    expect(dsReply).toMatchObject({ t: "board-reply", seq: 2, code: "board_invalid" });
    expect(dsMs).toBeLessThan(100);

    // Boundary: exactly MAX_BOARD_UPDATE_STRUCTS + 1 is refused, while MAX_BOARD_UPDATE_STRUCTS is accepted.
    now.t += 5_000;
    expect(sent(sendBoard(rooms, "b", emptyOriginFlood(777_003, MAX_BOARD_UPDATE_STRUCTS + 1), 3, 0), "b")[0])
      .toMatchObject({ t: "board-reply", seq: 3, code: "board_invalid" });
    expect(boardText(join(rooms, "c").board)).toBe("a".repeat(MAX_NOTES));
  });

  it("validates checklist tv/tvBase ancestry fields and preserves them across compaction", () => {
    const { rooms } = setup();
    join(rooms, "a");

    // Valid tv and tvBase are accepted and preserved through compaction.
    const good = client();
    good.doc.getArray("items").push([
      row("one", { tv: "ver_aaaa1111", tvBase: ["ver_00000000"], pos: "V".repeat(BOARD_COMPACT_POSITION) }),
    ]);
    expect(sent(sendBoard(rooms, "a", good.updates[0]!, 1, 0), "a")).toMatchObject([
      { t: "board-snapshot", generation: 1 },
    ]);
    const after = join(rooms, "b");
    expect(client(after.board).doc.getArray("items").toJSON()).toEqual([
      { id: "one", text: "one", done: false, doneBy: null, by: "Ada", pos: "00w", tv: "ver_aaaa1111", tvBase: ["ver_00000000"] },
    ]);

    // Malformed tv/tvBase shapes are rejected.
    const badCases: Record<string, unknown>[] = [
      { tv: "ver_aaaa1111" }, // missing tvBase
      { tvBase: [] }, // missing tv
      { tv: "short", tvBase: [] }, // tv too short
      { tv: "bad spaces!!", tvBase: [] }, // invalid characters
      { tv: "ver_aaaa1111", tvBase: "ver_00000000" }, // tvBase not array
      { tv: "ver_aaaa1111", tvBase: ["short"] }, // invalid ancestor entry
      { tv: "ver_aaaa1111", tvBase: Array.from({ length: MAX_TEXT_ANCESTRY + 1 }, (_, i) => `ver_${String(i).padStart(8, "0")}`) }, // too many ancestors
    ];
    let seq = 2;
    for (const fields of badCases) {
      const bad = client(after.board);
      bad.updates.length = 0;
      bad.doc.getArray("items").push([row(`bad-${seq}`, fields)]);
      expect(sent(sendBoard(rooms, "a", bad.updates[0]!, seq++, 1), "a")).toMatchObject([
        { t: "board-reply", code: "board_invalid" },
      ]);
    }
  });

  it("strips tv/tvBase when an accepted update changes row text without a fresh tv", () => {
    const { rooms } = setup();
    join(rooms, "a");
    join(rooms, "b");

    const ada = client();
    ada.doc.clientID = 100_000;
    ada.doc.getArray("items").push([row("one", { text: "Ada's text", tv: "ver_aaaa1111", tvBase: [] })]);
    expect(sent(sendBoard(rooms, "a", ada.updates.pop()!, 1, 0), "a")).toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);

    // Legacy tab writes text without changing tv.
    const legacy = client(join(rooms, "probe").board);
    rooms.leave("probe", true);
    legacy.doc.clientID = 200_000;
    legacy.updates.length = 0;
    legacy.doc.getArray<Y.Map<unknown>>("items").get(0).set("text", "Legacy text");
    const legacyEffects = sendBoard(rooms, "b", legacy.updates.pop()!, 1, 0);
    expect(sent(legacyEffects, "b")).toMatchObject([
      { t: "board" },
      { t: "board-reply", seq: 1, code: "ok" },
    ]);
    const afterLegacy = client(join(rooms, "probe2").board).doc.getArray("items").toJSON();
    rooms.leave("probe2", true);
    expect(afterLegacy).toEqual([
      { id: "one", text: "Legacy text", done: false, doneBy: null, by: "Ada", pos: "V" },
    ]);

    // Re-version the row, then change text while reusing the exact same tv string.
    const modern = client(join(rooms, "probe3").board);
    rooms.leave("probe3", true);
    modern.doc.clientID = 300_000;
    modern.updates.length = 0;
    modern.doc.transact(() => {
      const m = modern.doc.getArray<Y.Map<unknown>>("items").get(0);
      m.set("text", "Modern text");
      m.set("tv", "ver_bbbb2222");
      m.set("tvBase", []);
    });
    expect(sent(sendBoard(rooms, "a", modern.updates.pop()!, 2, 0), "a")).toEqual([{ t: "board-reply", seq: 2, code: "ok" }]);

    modern.doc.transact(() => {
      const m = modern.doc.getArray<Y.Map<unknown>>("items").get(0);
      m.set("text", "Reused tv text");
      m.set("tv", "ver_bbbb2222");
      m.set("tvBase", []);
    });
    expect(sent(sendBoard(rooms, "a", modern.updates.pop()!, 3, 0), "a")).toMatchObject([
      { t: "board" },
      { t: "board-reply", seq: 3, code: "ok" },
    ]);
    const afterReuse = client(join(rooms, "probe4").board).doc.getArray("items").toJSON();
    rooms.leave("probe4", true);
    expect(afterReuse).toEqual([
      { id: "one", text: "Reused tv text", done: false, doneBy: null, by: "Ada", pos: "V" },
    ]);
  });

  it("stages split pieces atomically and drops incomplete groups on leave, compaction, or timeout", () => {
    const { rooms, now } = setup();
    join(rooms, "a");
    join(rooms, "b");

    const seed = client();
    seed.doc.getText("notes").insert(0, "hello world");
    expect(sent(sendBoard(rooms, "a", seed.updates.pop()!, 1, 0), "a")).toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);

    // Piece 0 deletes "world", piece 1 deletes "hello " and inserts "replaced".
    const ada = client(join(rooms, "p0").board);
    rooms.leave("p0", true);
    ada.updates.length = 0;
    ada.doc.getText("notes").delete(6, 5);
    const piece0 = ada.updates.pop()!;
    ada.doc.transact(() => {
      ada.doc.getText("notes").delete(0, 6);
      ada.doc.getText("notes").insert(0, "replaced");
    });
    const piece1 = ada.updates.pop()!;

    // Staging piece 0 replies ok to Ada without mutating the room or broadcasting to Bo.
    const stage0 = rooms.board("a", { t: "board", seq: 2, generation: 0, update: piece0, split: { id: "grp_111111", index: 0, count: 2 } });
    expect(sent(stage0, "a")).toEqual([{ t: "board-reply", seq: 2, code: "ok" }]);
    expect(sent(stage0, "b")).toEqual([]);
    expect(boardText(join(rooms, "p1").board)).toBe("hello world");
    rooms.leave("p1", true);

    // Final piece commits and broadcasts the entire split as one atomic update.
    const commit = rooms.board("a", { t: "board", seq: 3, generation: 0, update: piece1, split: { id: "grp_111111", index: 1, count: 2 } });
    expect(sent(commit, "a")).toEqual([{ t: "board-reply", seq: 3, code: "ok" }]);
    const toBo = sent(commit, "b");
    expect(toBo).toHaveLength(1);
    expect(toBo[0]).toMatchObject({ t: "board" });
    expect(boardText(join(rooms, "p2").board)).toBe("replaced");
    rooms.leave("p2", true);

    // Timeout drops a staged split so a late second piece gets a recoverable board_stale without touching the board.
    const tDoc = client(join(rooms, "p3").board);
    rooms.leave("p3", true);
    tDoc.updates.length = 0;
    tDoc.doc.getText("notes").delete(0, 4);
    const tp0 = tDoc.updates.pop()!;
    tDoc.doc.getText("notes").insert(0, "NEW_");
    const tp1 = tDoc.updates.pop()!;
    expect(sent(rooms.board("a", { t: "board", seq: 4, generation: 0, update: tp0, split: { id: "grp_timeout", index: 0, count: 2 } }), "a"))
      .toEqual([{ t: "board-reply", seq: 4, code: "ok" }]);
    now.t += BOARD_SPLIT_TIMEOUT_MS + 1;
    rooms.sweep();
    expect(sent(rooms.board("a", { t: "board", seq: 5, generation: 0, update: tp1, split: { id: "grp_timeout", index: 1, count: 2 } }), "a"))
      .toMatchObject([{ t: "board-reply", seq: 5, code: "board_stale", settled: { seq: 3, generation: 0, code: "ok" } }]);
    expect(boardText(join(rooms, "p4").board)).toBe("replaced");
    rooms.leave("p4", true);

    // Leave drops a staged split; reconnecting reports no fake settled receipt for the discarded piece,
    // and sending index 1 directly gets a recoverable board_stale.
    const writer = "AAAAAAAAAAAAAAAAAAAA99";
    join(rooms, "c1", null, writer);
    expect(sent(rooms.board("c1", { t: "board", seq: 1, generation: 0, update: tp0, split: { id: "grp_leave1", index: 0, count: 2 } }), "c1"))
      .toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);
    rooms.leave("c1");
    const c2Joined = join(rooms, "c2", null, writer);
    expect(c2Joined.boardSettled).toBeNull();
    expect(sent(rooms.board("c2", { t: "board", seq: 2, generation: 0, update: tp1, split: { id: "grp_leave1", index: 1, count: 2 } }), "c2"))
      .toMatchObject([{ t: "board-reply", seq: 2, code: "board_stale", settled: null }]);
    rooms.leave("c2", true);
    expect(boardText(join(rooms, "p5").board)).toBe("replaced");
    rooms.leave("p5", true);

    // Compaction clears staged splits from other writers without overwriting their real prior receipt.
    expect(sent(rooms.board("a", { t: "board", seq: 6, generation: 0, update: tp0, split: { id: "grp_compact", index: 0, count: 2 } }), "a"))
      .toEqual([{ t: "board-reply", seq: 6, code: "ok" }]);
    const compactor = client();
    compactor.doc.getArray("items").push([row("c-split", { pos: "V".repeat(BOARD_COMPACT_POSITION) })]);
    const compactEffects = sendBoard(rooms, "b", compactor.updates.pop()!, 1, 0);
    expect(sent(compactEffects, "b")).toMatchObject([{ t: "board-snapshot", generation: 1 }]);
    expect(sent(compactEffects, "a")).toMatchObject([{ t: "board-snapshot", generation: 1, settled: { seq: 3, generation: 0, code: "ok" } }]);
    expect(sent(rooms.board("a", { t: "board", seq: 7, generation: 1, update: tp1, split: { id: "grp_compact", index: 1, count: 2 } }), "a"))
      .toMatchObject([{ t: "board-reply", seq: 7, code: "board_stale" }]);
    expect(boardText(join(rooms, "p6").board)).toBe("replaced");
    rooms.leave("p6", true);

    // Out-of-range split count is refused.
    expect(sent(rooms.board("b", {
      t: "board", seq: 2, generation: 1, update: tp0, split: { id: "grp_toomany", index: 0, count: MAX_BOARD_SPLIT_PIECES + 1 },
    }), "b")).toMatchObject([{ t: "board-reply", seq: 2, code: "board_invalid" }]);
  });

  it("deduplicates still-staged retries, refreshes timeout on retries and slow_down, requires increasing seq, and caps staged memory", () => {
    const now = { t: 0 };
    const rooms = new Rooms({ now: () => now.t, maxMembers: 10 });
    const aWriter = "AAAAAAAAAAAAAAAAAAAA01";
    join(rooms, "a", null, aWriter);
    join(rooms, "b");

    // Commit seq 1 so Ada has a real prior receipt.
    const seed = client();
    seed.doc.getText("notes").insert(0, "hello world");
    expect(sent(sendBoard(rooms, "a", seed.updates.pop()!, 1, 0), "a")).toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);

    const ada = client(join(rooms, "p0").board);
    rooms.leave("p0", true);
    ada.updates.length = 0;
    ada.doc.getText("notes").delete(6, 5);
    const piece0 = ada.updates.pop()!;
    ada.doc.transact(() => {
      ada.doc.getText("notes").delete(0, 6);
      ada.doc.getText("notes").insert(0, "done");
    });
    const piece1 = ada.updates.pop()!;

    // Stage piece 0 (seq 2). Prior receipt remains seq 1.
    expect(sent(rooms.board("a", { t: "board", seq: 2, generation: 0, update: piece0, split: { id: "grp_retry1", index: 0, count: 2 } }), "a"))
      .toEqual([{ t: "board-reply", seq: 2, code: "ok" }]);
    // Retry piece 0 at 10 s: deduplicated against board.staged and refreshes updatedAt.
    now.t += 10_000;
    expect(sent(rooms.board("a", { t: "board", seq: 2, generation: 0, update: piece0, split: { id: "grp_retry1", index: 0, count: 2 } }), "a"))
      .toEqual([{ t: "board-reply", seq: 2, code: "ok" }]);
    // Another 10 s (20 s since initial stage, 10 s since retry): still alive!
    now.t += 10_000;
    rooms.sweep();
    // Advancing with non-increasing seq is refused as board_invalid (and clears the stage).
    expect(sent(rooms.board("a", { t: "board", seq: 2, generation: 0, update: piece1, split: { id: "grp_retry1", index: 1, count: 2 } }), "a"))
      .toMatchObject([{ t: "board-reply", seq: 2, code: "board_invalid" }]);

    // Stage a new group (seq 3), let it expire (>15 s), then retry piece 0 (seq 3):
    // because seq 3 was NOT recorded as a committed ok receipt, piece 0 re-stages cleanly and piece 1 commits!
    expect(sent(rooms.board("a", { t: "board", seq: 3, generation: 0, update: piece0, split: { id: "grp_retry2", index: 0, count: 2 } }), "a"))
      .toEqual([{ t: "board-reply", seq: 3, code: "ok" }]);
    now.t += BOARD_SPLIT_TIMEOUT_MS + 1;
    rooms.sweep();
    expect(sent(rooms.board("a", { t: "board", seq: 3, generation: 0, update: piece0, split: { id: "grp_retry2", index: 0, count: 2 } }), "a"))
      .toEqual([{ t: "board-reply", seq: 3, code: "ok" }]);

    // Drain Ada's board bucket with a large staged attempt on a separate group? Instead drain via benign no-op?
    // Drain Ada's bucket with repeated retries of piece 0 (each costs 1 token) so piece 1 hits board_slow_down.
    now.t += 10_000;
    for (let i = 0; i < BOARD_BURST; i++) {
      rooms.board("a", { t: "board", seq: 3, generation: 0, update: piece0, split: { id: "grp_retry2", index: 0, count: 2 } });
    }
    expect(sent(rooms.board("a", { t: "board", seq: 4, generation: 0, update: piece1, split: { id: "grp_retry2", index: 1, count: 2 } }), "a"))
      .toEqual([{ t: "board-reply", seq: 4, code: "board_slow_down" }]);
    // Wait 10 s (past 15 s since initial re-stage if slow_down hadn't refreshed updatedAt), then commit piece 1.
    now.t += 10_000;
    rooms.sweep();
    expect(sent(rooms.board("a", { t: "board", seq: 4, generation: 0, update: piece1, split: { id: "grp_retry2", index: 1, count: 2 } }), "a"))
      .toEqual([{ t: "board-reply", seq: 4, code: "ok" }]);
    expect(boardText(join(rooms, "p1").board)).toBe("done");
    rooms.leave("p1", true);

    // Room-wide staging cap: 3 members each trying to stage ~240 KiB cannot exceed MAX_BOARD_STAGED_BYTES (512 KiB).
    const bigDoc = new Y.Doc();
    bigDoc.getText("notes").insert(0, "x".repeat(MAX_BOARD_UPDATE_BYTES - 1024));
    const bigPiece = toBase64(Y.encodeStateAsUpdate(bigDoc));
    bigDoc.destroy();
    expect(fromBase64(bigPiece)!.byteLength * 2).toBeLessThanOrEqual(MAX_BOARD_STAGED_BYTES);
    expect(fromBase64(bigPiece)!.byteLength * 3).toBeGreaterThan(MAX_BOARD_STAGED_BYTES);

    join(rooms, "m1");
    join(rooms, "m2");
    join(rooms, "m3");
    now.t += BOARD_REFILL_MS * BOARD_BURST;
    expect(sent(rooms.board("m1", { t: "board", seq: 1, generation: 0, update: bigPiece, split: { id: "grp_cap_m1", index: 0, count: 2 } }), "m1"))
      .toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);
    expect(sent(rooms.board("m2", { t: "board", seq: 1, generation: 0, update: bigPiece, split: { id: "grp_cap_m2", index: 0, count: 2 } }), "m2"))
      .toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);
    expect(sent(rooms.board("m3", { t: "board", seq: 1, generation: 0, update: bigPiece, split: { id: "grp_cap_m3", index: 0, count: 2 } }), "m3"))
      .toEqual([{ t: "board-reply", seq: 1, code: "board_slow_down" }]);

    // After timeout + sweep drops m1 and m2's staged splits, m3 can stage normally.
    now.t += BOARD_SPLIT_TIMEOUT_MS + 1;
    rooms.sweep();
    expect(sent(rooms.board("m3", { t: "board", seq: 1, generation: 0, update: bigPiece, split: { id: "grp_cap_m3", index: 0, count: 2 } }), "m3"))
      .toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);
  });

  it("advertises split staging on join and refuses board writes from pre-v2 clients with board_upgrade", () => {
    const { rooms } = setup();
    const modern = new SignalingSession(rooms, "modern", ROOM);
    const legacy = new SignalingSession(rooms, "legacy", ROOM);

    const modernJoined = sent(modern.receive(JSON.stringify({
      t: "join", room: ROOM, name: "Ada", resume: null, state, boardVersion: BOARD_PROTOCOL_VERSION,
    })), "modern").find((m) => m.t === "joined");
    expect(modernJoined).toMatchObject({ t: "joined", boardSplitStaging: true });

    // Legacy client omits boardVersion: joins and reads normally, including live broadcasts.
    const legacyJoined = sent(legacy.receive(JSON.stringify({
      t: "join", room: ROOM, name: "Old", resume: null, state,
    })), "legacy").find((m) => m.t === "joined");
    expect(legacyJoined).toMatchObject({ t: "joined", boardSplitStaging: true });

    const ada = client();
    ada.doc.getText("notes").insert(0, "shared notes");
    const adaUpdate = ada.updates.pop()!;
    const adaEffects = modern.receive(JSON.stringify({ t: "board", seq: 1, generation: 0, update: adaUpdate }));
    expect(sent(adaEffects, "modern")).toEqual([{ t: "board-reply", seq: 1, code: "ok" }]);
    expect(sent(adaEffects, "legacy")).toEqual([{ t: "board", update: adaUpdate }]);

    // Legacy client tries to write to the board: refused with board_upgrade and board stays intact.
    const oldDoc = client(adaUpdate);
    oldDoc.updates.length = 0;
    oldDoc.doc.getText("notes").delete(0, 6);
    const oldWrite = oldDoc.updates.pop()!;
    const refused = legacy.receive(JSON.stringify({ t: "board", seq: 1, generation: 0, update: oldWrite }));
    expect(sent(refused, "legacy")).toMatchObject([{
      t: "board-reply",
      seq: 1,
      code: "board_upgrade",
      message: "Refresh the page to keep editing the board.",
      generation: 0,
      settled: { seq: 1, generation: 0, code: "board_upgrade", message: "Refresh the page to keep editing the board." },
    }]);
    expect(sent(refused, "modern")).toEqual([]);
    expect(boardText(join(rooms, "check").board)).toBe("shared notes");
    rooms.leave("check", true);

    // Retrying the same seq returns the cached board_upgrade refusal without looping or mutating.
    const retried = legacy.receive(JSON.stringify({ t: "board", seq: 1, generation: 0, update: oldWrite }));
    expect(sent(retried, "legacy")).toMatchObject([{ t: "board-reply", seq: 1, code: "board_upgrade" }]);
  });
});
