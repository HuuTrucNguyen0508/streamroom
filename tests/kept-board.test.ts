import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import * as Y from "yjs";
import { afterEach, describe, expect, it } from "vitest";
import { BoardFiles } from "../src/server/board-files.ts";
import { KEPT_BOARD_MS, keptBoardUsable } from "../src/server/kept-boards.ts";
import { Rooms, boardToKeep, restoredBoard, type BoardKeeper, type Effect } from "../src/server/rooms.ts";
import { SignalingSession } from "../src/server/signaling.ts";
import { BOARD_PROTOCOL_VERSION, fromBase64, toBase64 } from "../src/shared/board.ts";
import { BALLOT_PREFIX, voterKey } from "../src/shared/votes.ts";
import { parseClientMessage, type MemberState, type RoomId, type ServerMessage } from "../src/shared/protocol.ts";

const ROOM = "AAAAAAAAAAAAAAAAAAAAAA" as RoomId;
const TEMP = "BBBBBBBBBBBBBBBBBBBBBB" as RoomId;
const state: MemberState = { muted: false, hasMic: true, share: null };
const DAY = 24 * 3600 * 1000;

function sent(effects: Effect[], to: string): ServerMessage[] {
  return effects.flatMap((e) => (e.kind === "send" && e.to === to ? [e.msg] : []));
}

/** An in-memory keeper that keeps ROOM only, and records what it was asked. */
function memoryKeeper(kept: RoomId[] = [ROOM]) {
  const stored = new Map<RoomId, Uint8Array>();
  const calls: string[] = [];
  const keeper: BoardKeeper = {
    keeps: (id) => kept.includes(id),
    restore: (id) => { calls.push(`restore ${id}`); return stored.get(id) ?? null; },
    keep: (id, board) => { calls.push(`keep ${id} ${board ? "board" : "null"}`); if (board) stored.set(id, board); else stored.delete(id); },
    clear: (id) => { calls.push(`clear ${id}`); stored.delete(id); },
  };
  return { keeper, stored, calls };
}

function setup(boards?: BoardKeeper, now = { t: 0 }) {
  let n = 0;
  const rooms = new Rooms({ now: () => now.t, makeId: (bytes) => `id${String(++n).padStart(bytes, "0")}`, boards });
  return { rooms, now };
}

function join(rooms: Rooms, conn: string, room: RoomId = ROOM) {
  const r = rooms.join(conn, room, conn.toUpperCase(), state, null, false, undefined, undefined, BOARD_PROTOCOL_VERSION, true);
  const joined = sent(r.effects, conn).find((m) => m.t === "joined");
  if (!r.ok || joined?.t !== "joined") throw new Error("join failed");
  return joined;
}

function notesOf(board: string | Uint8Array): string {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, typeof board === "string" ? fromBase64(board)! : board);
  const notes = doc.getText("notes").toString();
  doc.destroy();
  return notes;
}

/** Write notes onto the board as `conn` would, from the board it joined with. */
function writeNotes(rooms: Rooms, conn: string, from: string, text: string, seq = 1, generation = 0): Effect[] {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, fromBase64(from)!);
  let update: Uint8Array | undefined;
  doc.on("update", (u: Uint8Array) => { update = u; });
  doc.getText("notes").insert(doc.getText("notes").length, text);
  doc.destroy();
  return rooms.board(conn, { t: "board", seq, generation, update: toBase64(update!) });
}

function boardWith(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText("notes").insert(0, text);
  const bytes = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return bytes;
}

describe("kept boards in Rooms", () => {
  it("forgets a temporary room's board when it empties, as before", () => {
    const { keeper, calls } = memoryKeeper();
    const { rooms } = setup(keeper);
    const a = join(rooms, "a", TEMP);
    writeNotes(rooms, "a", a.board, "gone soon");
    rooms.leave("a", true);
    const back = join(rooms, "b", TEMP);
    expect(notesOf(back.board)).toBe("");
    expect(calls).toEqual([]);
  });

  it("gives a kept room its board back after everyone leaves", () => {
    const { keeper, stored } = memoryKeeper();
    const { rooms } = setup(keeper);
    const a = join(rooms, "a");
    expect(sent(writeNotes(rooms, "a", a.board, "bring snacks"), "a")).toContainEqual({ t: "board-reply", seq: 1, code: "ok" });
    rooms.leave("a", true);
    expect(rooms.roomCount).toBe(0);
    expect(notesOf(stored.get(ROOM)!)).toBe("bring snacks");

    const back = join(rooms, "b");
    expect(notesOf(back.board)).toBe("bring snacks");
    // A new room lifetime: clients start the board over rather than merge into the old one.
    expect(back.boardEpoch).not.toBe(a.boardEpoch);
    expect(back.boardGeneration).toBe(0);
    // The restored board keeps taking edits.
    expect(sent(writeNotes(rooms, "b", back.board, " and cups"), "b")).toContainEqual({ t: "board-reply", seq: 1, code: "ok" });
    rooms.leave("b");
    expect(notesOf(stored.get(ROOM)!)).toBe("bring snacks and cups");
  });

  it("drops the kept copy when the board is left blank", () => {
    const { keeper, stored, calls } = memoryKeeper();
    stored.set(ROOM, boardWith("old"));
    const { rooms } = setup(keeper);
    const a = join(rooms, "a");
    expect(notesOf(a.board)).toBe("old");
    const doc = new Y.Doc();
    Y.applyUpdate(doc, fromBase64(a.board)!);
    let update: Uint8Array | undefined;
    doc.on("update", (u: Uint8Array) => { update = u; });
    doc.getText("notes").delete(0, 3);
    expect(sent(rooms.board("a", { t: "board", seq: 1, generation: 0, update: toBase64(update!) }), "a")).toContainEqual({ t: "board-reply", seq: 1, code: "ok" });
    rooms.leave("a");
    expect(calls.at(-1)).toBe(`keep ${ROOM} null`);
    expect(stored.has(ROOM)).toBe(false);
  });

  it("lets only the host clear the board, for everyone and for good", () => {
    const { keeper, stored, calls } = memoryKeeper();
    const { rooms } = setup(keeper);
    const a = join(rooms, "a");
    const b = join(rooms, "b");
    writeNotes(rooms, "a", a.board, "plans");
    rooms.leave("a");
    rooms.leave("b");
    expect(stored.has(ROOM)).toBe(true);

    join(rooms, "c");
    const friend = join(rooms, "d");
    expect(notesOf(friend.board)).toBe("plans");
    expect(sent(rooms.clearBoard("d"), "d")).toEqual([{ t: "error", code: "not_host", message: "Only the host can clear the board." }]);
    expect(stored.has(ROOM)).toBe(true);

    const fx = rooms.clearBoard("c");
    expect(calls).toContain(`clear ${ROOM}`);
    expect(stored.has(ROOM)).toBe(false);
    for (const conn of ["c", "d"]) {
      const [snapshot] = sent(fx, conn);
      expect(snapshot).toMatchObject({ t: "board-snapshot", generation: 1 });
      if (snapshot?.t !== "board-snapshot") throw new Error("no snapshot");
      expect(notesOf(snapshot.board)).toBe("");
    }
    // Edits sent against the cleared board's generation come back stale with the empty board.
    const stale = sent(writeNotes(rooms, "d", friend.board, " more"), "d");
    expect(stale).toContainEqual(expect.objectContaining({ t: "board-reply", code: "board_stale", generation: 1 }));
    // Nothing on the board, so nothing comes back after everyone leaves.
    rooms.leave("c");
    rooms.leave("d");
    expect(notesOf(join(rooms, "e").board)).toBe("");
  });

  it("gives a reconnecting older client a new board epoch after a clear", () => {
    const { keeper } = memoryKeeper();
    const { rooms } = setup(keeper);
    join(rooms, "host");
    const before = sent(rooms.join("old", ROOM, "Old", state, null).effects, "old").find((m) => m.t === "joined")!;
    expect(rooms.clearBoard("host")).toContainEqual({ kind: "close", to: "old", reason: "board cleared" });
    rooms.leave("old");
    const after = sent(rooms.join("again", ROOM, "Old", state, before.resume, true).effects, "again").find((m) => m.t === "joined")!;
    expect(after.boardEpoch).not.toBe(before.boardEpoch);
    expect(after.you).toBe(before.you);
    expect(notesOf(after.board)).toBe("");
  });

  it("leaves the live board intact if permanent storage refuses to clear it", () => {
    const { keeper } = memoryKeeper();
    keeper.clear = () => { throw new Error("storage unavailable"); };
    const { rooms } = setup(keeper);
    const host = join(rooms, "host");
    writeNotes(rooms, "host", host.board, "Keep this");
    expect(sent(rooms.clearBoard("host"), "host")[0]).toMatchObject({ t: "error", code: "board_clear_failed" });
    expect(notesOf(join(rooms, "guest").board)).toBe("Keep this");
  });

  it("takes a board-clear message from the wire", () => {
    expect(parseClientMessage(JSON.stringify({ t: "board-clear" }))).toEqual({ t: "board-clear" });
    const { keeper, stored } = memoryKeeper();
    stored.set(ROOM, boardWith("wire"));
    const { rooms } = setup(keeper);
    join(rooms, "a");
    const fx = new SignalingSession(rooms, "a", ROOM).receive(JSON.stringify({ t: "board-clear" }));
    expect(sent(fx, "a")[0]).toMatchObject({ t: "board-snapshot", generation: 1 });
    expect(stored.has(ROOM)).toBe(false);
  });

  it("starts empty from a corrupt or oversized kept board, and never throws", () => {
    const garbage = [
      Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9),
      boardWith("cut short").slice(0, 6),
      new Uint8Array(300 * 1024).fill(1),
    ];
    for (const bytes of garbage) {
      const { keeper, stored } = memoryKeeper();
      stored.set(ROOM, bytes);
      const { rooms } = setup(keeper);
      const a = join(rooms, "a");
      expect(notesOf(a.board)).toBe("");
      expect(stored.has(ROOM)).toBe(false);
      expect(sent(writeNotes(rooms, "a", a.board, "fresh"), "a")).toContainEqual({ t: "board-reply", seq: 1, code: "ok" });
    }
    const throwing: BoardKeeper = {
      keeps: () => true,
      restore: () => { throw new Error("disk gone"); },
      keep: () => { throw new Error("disk gone"); },
      clear: () => { throw new Error("disk gone"); },
    };
    const { rooms } = setup(throwing);
    const a = join(rooms, "a");
    writeNotes(rooms, "a", a.board, "still works");
    expect(sent(rooms.clearBoard("a"), "a")[0]).toMatchObject({ t: "error", code: "board_clear_failed" });
    expect(() => rooms.leave("a")).not.toThrow();
  });

  it("rejects a valid Yjs document with an invalid checklist", () => {
    const doc = new Y.Doc();
    const row = new Y.Map<unknown>();
    for (const [field, value] of Object.entries({ id: "1", text: "A row", done: "no", by: "Ada", doneBy: null, pos: 1 })) row.set(field, value);
    doc.getArray("items").push([row]);
    const stored = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    expect(restoredBoard(stored)).toBeNull();
  });

  it("restores open votes without ballots and preserves the closed results", () => {
    const doc = new Y.Doc();
    const voter = voterKey(ROOM, "AAAAAAAAAAAAAAAAAAAAAA");
    const ballot = BALLOT_PREFIX + voter;
    for (const closed of [false, true]) {
      const poll = new Y.Map<unknown>();
      for (const [field, value] of Object.entries({
        id: closed ? "closed" : "open", question: "Play again?", creator: voter, by: "Ada",
        options: [{ id: "yes", text: "Yes" }, { id: "no", text: "No" }],
        closed, closedBy: closed ? "Ada" : null, [ballot]: { option: "yes", name: "Ada", ver: "abcdefgh" },
      })) poll.set(field, value);
      doc.getArray("votes").push([poll]);
    }
    const restored = restoredBoard(Y.encodeStateAsUpdate(doc))!;
    doc.destroy();

    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, restored.encoded);
    const [open, closed] = fresh.getArray<Y.Map<unknown>>("votes").toArray();
    expect(open?.has(ballot)).toBe(false);
    expect(closed?.get(ballot)).toMatchObject({ option: "yes", name: "Ada" });
    fresh.destroy();
  });

  it("compacts what it keeps under an author nobody can write as", () => {
    const kept = boardToKeep(boardWith("hello"))!;
    expect(notesOf(kept)).toBe("hello");
    expect(boardToKeep(Uint8Array.of(0, 0))).toBeNull();
    const restored = restoredBoard(kept)!;
    expect(notesOf(restored.encoded)).toBe("hello");
    expect(restored.client).not.toBe(0);
  });
});

describe("kept board files (Bun)", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const scratch = () => {
    const dir = mkdtempSync(pathJoin(tmpdir(), "streamroom-boards-"));
    dirs.push(dir);
    return pathJoin(dir, "boards");
  };

  it("expires a board 7 days after the last visit, and each visit restarts the 7 days", () => {
    const dir = scratch();
    const now = { t: 1_000 };
    const files = new BoardFiles(dir, (id) => id === ROOM, () => now.t);
    files.keep(ROOM, boardWith("week"));
    now.t += 6 * DAY;
    expect(notesOf(files.restore(ROOM)!)).toBe("week");
    // Six more days: 12 since it was saved, 6 since the visit.
    now.t += 6 * DAY;
    files.sweep(() => false);
    expect(notesOf(files.restore(ROOM)!)).toBe("week");
    now.t += KEPT_BOARD_MS;
    files.sweep(() => false);
    expect(existsSync(pathJoin(dir, `${ROOM}.json`))).toBe(false);
    expect(files.restore(ROOM)).toBeNull();
  });

  it("restores through Rooms after the server forgets the room", () => {
    const dir = scratch();
    const now = { t: 0 };
    const files = new BoardFiles(dir, (id) => id === ROOM, () => now.t);
    const first = setup(files, now);
    const a = join(first.rooms, "a");
    writeNotes(first.rooms, "a", a.board, "after restart");
    first.rooms.leave("a");
    // Atomic writes leave no temp file behind.
    expect(readdirSync(dir)).toEqual([`${ROOM}.json`]);
    now.t = 3 * DAY;
    const second = setup(new BoardFiles(dir, (id) => id === ROOM, () => now.t), now);
    expect(notesOf(join(second.rooms, "b").board)).toBe("after restart");
  });

  it("skips rooms in use and deletes boards of rooms no longer kept", () => {
    const dir = scratch();
    const now = { t: 0 };
    const kept = new Set<RoomId>([ROOM, TEMP]);
    const files = new BoardFiles(dir, (id) => kept.has(id), () => now.t);
    files.keep(ROOM, boardWith("busy"));
    files.keep(TEMP, boardWith("deleted room"));
    kept.delete(TEMP);
    now.t = KEPT_BOARD_MS + 1;
    files.sweep((id) => id === ROOM);
    expect(existsSync(pathJoin(dir, `${ROOM}.json`))).toBe(true);
    expect(existsSync(pathJoin(dir, `${TEMP}.json`))).toBe(false);
  });

  it("only sweeps temporary files belonging to a board", () => {
    const dir = scratch();
    const files = new BoardFiles(dir, () => true);
    files.keep(ROOM, boardWith("busy"));
    writeFileSync(pathJoin(dir, "unrelated.tmp"), "keep");
    writeFileSync(pathJoin(dir, `${ROOM}.json.tmp`), "interrupted write");
    files.sweep(() => false);
    expect(readdirSync(dir).sort()).toEqual([`${ROOM}.json`, "unrelated.tmp"]);
  });

  it("drops a corrupt file or one from another board version", () => {
    const dir = scratch();
    const files = new BoardFiles(dir, () => true, () => 0);
    files.keep(ROOM, boardWith("x"));
    const path = pathJoin(dir, `${ROOM}.json`);
    writeFileSync(path, "{not json");
    expect(files.restore(ROOM)).toBeNull();
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, JSON.stringify({ v: BOARD_PROTOCOL_VERSION + 1, visitedAt: 0, board: toBase64(boardWith("future")) }));
    expect(files.restore(ROOM)).toBeNull();
    writeFileSync(path, JSON.stringify({ v: BOARD_PROTOCOL_VERSION, visitedAt: 0, board: "!!" }));
    expect(files.restore(ROOM)).toBeNull();
    writeFileSync(path, JSON.stringify({ v: BOARD_PROTOCOL_VERSION, visitedAt: 0, board: "A".repeat(400_000) }));
    expect(files.restore(ROOM)).toBeNull();
    expect(existsSync(path)).toBe(false);
    // A blob that decodes but isn't a board gives an empty one through Rooms.
    writeFileSync(path, JSON.stringify({ v: BOARD_PROTOCOL_VERSION, visitedAt: 0, board: toBase64(Uint8Array.of(9, 9, 9, 9)) }));
    expect(notesOf(join(setup(files).rooms, "a").board)).toBe("");
    expect(existsSync(path)).toBe(false);
  });

  it("knows a usable record", () => {
    expect(keptBoardUsable({ v: BOARD_PROTOCOL_VERSION, visitedAt: 0 }, KEPT_BOARD_MS - 1)).toBe(true);
    expect(keptBoardUsable({ v: BOARD_PROTOCOL_VERSION, visitedAt: 0 }, KEPT_BOARD_MS)).toBe(false);
    expect(keptBoardUsable({ v: BOARD_PROTOCOL_VERSION - 1, visitedAt: 0 }, 0)).toBe(false);
    expect(keptBoardUsable({ v: BOARD_PROTOCOL_VERSION, visitedAt: "0" }, 0)).toBe(false);
    expect(keptBoardUsable(null, 0)).toBe(false);
  });
});
