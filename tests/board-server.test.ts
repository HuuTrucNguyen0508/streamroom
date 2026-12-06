import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { Rooms, type Effect } from "../src/server/rooms.ts";
import { SignalingSession } from "../src/server/signaling.ts";
import { MAX_BOARD_STATE_BYTES, MAX_BOARD_UPDATE_BYTES, fromBase64, toBase64 } from "../src/shared/board.ts";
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

describe("board messages", () => {
  it("accepts a base64 update up to the size limit", () => {
    const update = toBase64(new Uint8Array(MAX_BOARD_UPDATE_BYTES).fill(7));
    expect(parseClientMessage(JSON.stringify({ t: "board", update }))).toEqual({ t: "board", update });
  });

  it("rejects updates that are empty, too big, or not base64", () => {
    for (const update of ["", "not base64!", "AAA", 42, null, toBase64(new Uint8Array(MAX_BOARD_UPDATE_BYTES + 1))]) {
      expect(parseClientMessage(JSON.stringify({ t: "board", update }))).toBeNull();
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
    const effects = rooms.board("a", ada.updates[0]!);
    expect(sent(effects, "a")).toEqual([]);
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
    rooms.board("a", ada.updates[0]!);
    rooms.board("b", bo.updates[0]!);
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
    rooms.board("a", ada.updates[0]!);
    const effects = rooms.board("a", toBase64(new TextEncoder().encode("definitely not a yjs update")));
    expect(sent(effects, "a")).toEqual([{ t: "error", code: "board_invalid", message: expect.any(String) }]);
    expect(sent(effects, "b")).toEqual([]);
    expect(boardText(join(rooms, "c").board)).toBe("kept");
  });

  it("refuses the update that would grow the board past its cap, and keeps everything before it", () => {
    const { rooms, now } = setup();
    join(rooms, "a");
    const ada = client();
    const chunk = "x".repeat(MAX_BOARD_UPDATE_BYTES - 200);
    let refused: ServerMessage[] = [];
    let accepted = 0;
    for (let i = 0; i < 40 && refused.length === 0; i++) {
      now.t += 1000;
      ada.doc.getText("notes").insert(0, chunk);
      refused = sent(rooms.board("a", ada.updates.at(-1)!), "a");
      if (refused.length === 0) accepted++;
    }
    expect(refused).toEqual([{ t: "error", code: "board_full", message: expect.any(String) }]);
    expect(accepted).toBe(Math.floor(MAX_BOARD_STATE_BYTES / chunk.length));
    const board = join(rooms, "b").board;
    expect(boardText(board).length).toBe(accepted * chunk.length);
    expect(fromBase64(board)!.byteLength).toBeLessThanOrEqual(MAX_BOARD_STATE_BYTES);
  });

  it("limits each member to a burst of 30 updates, refilled at ten a second", () => {
    const { rooms, now } = setup();
    join(rooms, "a");
    join(rooms, "b");
    const ada = client();
    const send = () => {
      ada.doc.getText("notes").insert(0, "a");
      return rooms.board("a", ada.updates.at(-1)!);
    };
    for (let i = 0; i < 30; i++) expect(sent(send(), "b")).toHaveLength(1);
    const refused = send();
    expect(sent(refused, "a")).toEqual([{ t: "error", code: "board_slow_down", message: expect.any(String) }]);
    expect(sent(refused, "b")).toEqual([]);
    now.t += 100;
    expect(sent(send(), "b")).toHaveLength(1);
  });

  it("keeps a dropped member's rate limit when they come back", () => {
    const { rooms } = setup();
    const a = join(rooms, "a");
    join(rooms, "b");
    const ada = client();
    for (let i = 0; i < 30; i++) {
      ada.doc.getText("notes").insert(0, "a");
      rooms.board("a", ada.updates.at(-1)!);
    }
    rooms.leave("a");
    join(rooms, "a2", a.resume);
    ada.doc.getText("notes").insert(0, "a");
    expect(sent(rooms.board("a2", ada.updates.at(-1)!), "a2")).toEqual([{ t: "error", code: "board_slow_down", message: expect.any(String) }]);
  });

  it("wipes the board when the room empties, and gives the next room at the invite a new epoch", () => {
    const { rooms } = setup();
    const first = join(rooms, "a");
    const ada = client();
    ada.doc.getText("notes").insert(0, "gone soon");
    rooms.board("a", ada.updates[0]!);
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
    rooms.board("a", ada.updates[0]!);
    rooms.leave("a");
    const back = join(rooms, "a2", a.resume);
    expect(boardText(back.board)).toBe("still here");
    expect(back.boardEpoch).toBe(a.boardEpoch);
  });

  it("asks someone who isn't in a room to join first", () => {
    const { rooms } = setup();
    expect(sent(rooms.board("x", client().updates[0] ?? "AAAA"), "x")).toEqual([{ t: "error", code: "not_joined", message: expect.any(String) }]);
  });

  it("reaches the room through a signaling session", () => {
    const { rooms } = setup();
    join(rooms, "a");
    join(rooms, "b");
    const ada = client();
    ada.doc.getText("notes").insert(0, "via the wire");
    const effects = new SignalingSession(rooms, "a", ROOM).receive(JSON.stringify({ t: "board", update: ada.updates[0] }));
    expect(sent(effects, "b")).toEqual([{ t: "board", update: ada.updates[0] }]);
  });
});
