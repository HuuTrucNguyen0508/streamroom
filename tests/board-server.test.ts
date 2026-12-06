import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { Rooms, type Effect } from "../src/server/rooms.ts";
import { SignalingSession } from "../src/server/signaling.ts";
import { MAX_BOARD_ITEMS, MAX_BOARD_STATE_BYTES, MAX_BOARD_UPDATE_BYTES, MAX_NOTES, fromBase64, toBase64 } from "../src/shared/board.ts";
import { parseClientMessage, type MemberState, type RoomId, type ServerMessage } from "../src/shared/protocol.ts";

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

function sendBoard(rooms: Rooms, conn: string, update: string, seq = 1): Effect[] {
  return rooms.board(conn, { t: "board", seq, update });
}

function join(rooms: Rooms, conn: string, resume: string | null = null) {
  const r = rooms.join(conn, ROOM, conn.toUpperCase(), state, resume, resume !== null);
  const joined = sent(r.effects, conn).find((m) => m.t === "joined");
  if (!r.ok || joined?.t !== "joined") throw new Error("join failed");
  return joined;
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
  it("accepts a base64 update up to the size limit", () => {
    const update = toBase64(new Uint8Array(MAX_BOARD_UPDATE_BYTES).fill(7));
    expect(parseClientMessage(JSON.stringify({ t: "board", seq: 7, update }))).toEqual({ t: "board", seq: 7, update });
  });

  it("rejects updates that are empty, too big, or not base64", () => {
    for (const update of ["", "not base64!", "AAA", 42, null, toBase64(new Uint8Array(MAX_BOARD_UPDATE_BYTES + 1))]) {
      expect(parseClientMessage(JSON.stringify({ t: "board", seq: 1, update }))).toBeNull();
    }
  });

  it("requires a positive safe integer sequence number for the reply", () => {
    for (const seq of [undefined, 0, -1, 0.1, "1", Number.MAX_SAFE_INTEGER + 1]) {
      expect(parseClientMessage(JSON.stringify({ t: "board", seq, update: "AAA=" }))).toBeNull();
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
    expect(sent(effects, "a")).toEqual([{ t: "board-reply", seq: 1, code: "board_invalid", message: expect.any(String), board: expect.any(String) }]);
    expect(sent(effects, "b")).toEqual([]);
    expect(boardText(join(rooms, "c").board)).toBe("kept");
  });

  it("keeps the existing board when a valid checklist would exceed the encoded state cap", () => {
    const { rooms, now } = setup();
    join(rooms, "a");
    const ada = client();
    const pos = "V".repeat(MAX_BOARD_UPDATE_BYTES - 2000);
    let refused: ServerMessage[] = [];
    let accepted = 0;
    for (let i = 0; i < 40 && refused.length === 0; i++) {
      now.t += 1000;
      ada.doc.getArray("items").push([row(`item-${i}`, { pos })]);
      refused = sent(sendBoard(rooms, "a", ada.updates.at(-1)!), "a").filter((m) => m.t === "board-reply" && m.code !== "ok");
      if (refused.length === 0) accepted++;
    }
    expect(refused).toEqual([{ t: "board-reply", seq: 1, code: "board_full", message: expect.any(String), board: expect.any(String) }]);
    expect(accepted).toBe(Math.floor(MAX_BOARD_STATE_BYTES / (pos.length + 100)));
    const board = join(rooms, "b").board;
    expect(client(board).doc.getArray("items").length).toBe(accepted);
    expect(fromBase64(board)!.byteLength).toBeLessThanOrEqual(MAX_BOARD_STATE_BYTES);
  });

  it.each(["items", "notes"] as const)("rejects a concurrent addition that exceeds the %s limit", (kind) => {
    const { rooms } = setup();
    join(rooms, "seed");
    const seed = client();
    if (kind === "items") {
      seed.doc.getArray("items").push(Array.from({ length: MAX_BOARD_ITEMS - 1 }, (_, i) => row(`item-${i}`)));
    } else {
      seed.doc.getText("notes").insert(0, "x".repeat(10_000));
      seed.doc.getText("notes").insert(10_000, "x".repeat(9000));
    }
    for (const update of seed.updates) sendBoard(rooms, "seed", update);
    const ada = client(join(rooms, "a").board);
    const bo = client(join(rooms, "b").board);
    for (const [name, tab] of [["a", ada], ["b", bo]] as const) {
      if (kind === "items") tab.doc.getArray("items").push([row(name)]);
      else tab.doc.getText("notes").insert(0, name.repeat(1000));
    }
    sendBoard(rooms, "a", ada.updates[0]!);
    const rejected = sendBoard(rooms, "b", bo.updates[0]!);
    expect(sent(rejected, "b")).toEqual([{ t: "board-reply", seq: 1, code: "board_full", message: expect.any(String), board: expect.any(String) }]);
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
    expect(sent(rejected, "a")).toEqual([{ t: "board-reply", seq: 1, code: "board_invalid", message: expect.any(String), board: expect.any(String) }]);
    expect(sent(rejected, "b")).toEqual([]);
    expect(join(rooms, "c").board).toBe(a.board);
  });

  it("refuses a row whose text exceeds the limit", () => {
    const { rooms } = setup();
    join(rooms, "a");
    const ada = client();
    ada.doc.getArray("items").push([row("one", { text: "x".repeat(201) })]);
    expect(sent(sendBoard(rooms, "a", ada.updates[0]!), "a")).toEqual([{ t: "board-reply", seq: 1, code: "board_full", message: expect.any(String), board: expect.any(String) }]);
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
    expect(sent(rejected, "a")).toEqual([{ t: "board-reply", seq: 1, code: "board_invalid", message: expect.any(String), board: expect.any(String) }]);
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
    expect(sent(refused, "a")).toEqual([{ t: "board-reply", seq: 1, code: "board_slow_down" }]);
    expect(sent(refused, "b")).toEqual([]);
    now.t += 100;
    expect(sent(sendBoard(rooms, "a", ada.updates.at(-1)!), "b")).toHaveLength(1);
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
    expect(sent(sendBoard(rooms, "a2", ada.updates.at(-1)!), "a2")).toEqual([{ t: "board-reply", seq: 1, code: "board_slow_down" }]);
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
    ada.doc.getText("notes").insert(0, "via the wire");
    const effects = new SignalingSession(rooms, "a", ROOM).receive(JSON.stringify({ t: "board", seq: 42, update: ada.updates[0] }));
    expect(sent(effects, "b")).toEqual([{ t: "board", update: ada.updates[0] }]);
    expect(sent(effects, "a")).toEqual([{ t: "board-reply", seq: 42, code: "ok" }]);
  });
});
