import { describe, expect, it } from "vitest";
import { JOIN_BURST, JOIN_REFILL_MS, Rooms, type Effect } from "../src/server/rooms.ts";
import { CHAT_HISTORY, CHAT_HISTORY_BYTES, MAX_CHAT_TEXT, RESUME_GRACE_MS, type MemberState, type RoomId, type ServerMessage } from "../src/shared/protocol.ts";

const ROOM = "AAAAAAAAAAAAAAAAAAAAAA" as RoomId;
const OTHER = "BBBBBBBBBBBBBBBBBBBBBB" as RoomId;
const state: MemberState = { muted: false, hasMic: true, share: null };

function setup(now = { t: 0 }) {
  let n = 0;
  const rooms = new Rooms({ now: () => now.t, makeId: (bytes) => `id${String(++n).padStart(bytes, "0")}` });
  return { rooms, now };
}

function sent(effects: Effect[], to: string): ServerMessage[] {
  return effects.flatMap((e) => (e.kind === "send" && e.to === to ? [e.msg] : []));
}

function tokenOf(effects: Effect[], conn: string): string {
  const joined = sent(effects, conn).find((m) => m.t === "joined");
  if (joined?.t !== "joined") throw new Error("no joined message");
  return joined.resume;
}

function joinOk(rooms: Rooms, conn: string, room: RoomId = ROOM, resume: string | null = null) {
  const r = rooms.join(conn, room, conn.toUpperCase(), state, resume);
  if (!r.ok) throw new Error(`join failed: ${r.error}`);
  const joined = sent(r.effects, conn).find((m) => m.t === "joined");
  if (joined?.t !== "joined") throw new Error("no joined message");
  return { ...r, joined };
}

describe("Rooms", () => {
  it("creates a room on first join and makes that member host", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    expect(a.joined.room.hostId).toBe(a.memberId);
    expect(a.joined.room.members.map((m) => m.name)).toEqual(["A"]);
    expect(rooms.peek(ROOM)).toEqual({ members: 1, max: 3, locked: false });
  });

  it("tells existing members about a new joiner and gives the joiner the full roster", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    const b = joinOk(rooms, "b");
    expect(sent(b.effects, "a")).toEqual([{ t: "member-joined", member: { id: b.memberId, name: "B", state, session: expect.any(String) } }]);
    expect(b.joined.room.members.map((m) => m.id)).toEqual([a.memberId, b.memberId]);
    expect(b.joined.room.hostId).toBe(a.memberId);
  });

  it("caps a room at three members", () => {
    const { rooms } = setup();
    joinOk(rooms, "a");
    joinOk(rooms, "b");
    joinOk(rooms, "c");
    const d = rooms.join("d", ROOM, "D", state, null);
    expect(d).toEqual({ ok: false, error: "full", effects: [] });
    expect(rooms.peek(ROOM).members).toBe(3);
  });

  it("uses each room's own seat count, defaulting to three", () => {
    const seats = new Map<RoomId, number>([[ROOM, 2], [OTHER, 10]]);
    const rooms = new Rooms({ capacityOf: (id) => seats.get(id) });
    joinOk(rooms, "a");
    joinOk(rooms, "b");
    expect(rooms.join("c", ROOM, "C", state, null)).toMatchObject({ ok: false, error: "full" });
    expect(rooms.peek(ROOM)).toEqual({ members: 2, max: 2, locked: false });
    for (let i = 0; i < 10; i++) joinOk(rooms, `o${i}`, OTHER);
    expect(rooms.join("o10", OTHER, "O", state, null)).toMatchObject({ ok: false, error: "full" });
    expect(rooms.peek("CCCCCCCCCCCCCCCCCCCCCC" as RoomId).max).toBe(3);
  });

  it("lets only the host lock, and a locked room rejects new joiners", () => {
    const { rooms } = setup();
    joinOk(rooms, "a");
    joinOk(rooms, "b");
    expect(sent(rooms.setLocked("b", true), "b")[0]).toMatchObject({ t: "error", code: "not_host" });
    const fx = rooms.setLocked("a", true);
    expect(sent(fx, "a")).toEqual([{ t: "room", hostId: expect.any(String), locked: true }]);
    expect(sent(fx, "b")).toHaveLength(1);
    expect(rooms.join("c", ROOM, "C", state, null)).toMatchObject({ ok: false, error: "locked" });
    rooms.setLocked("a", false);
    expect(rooms.join("c", ROOM, "C", state, null).ok).toBe(true);
  });

  it("passes host to the longest-present member when the host leaves", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    const b = joinOk(rooms, "b");
    joinOk(rooms, "c");
    const fx = rooms.leave("a");
    expect(sent(fx, "b")).toEqual([
      { t: "member-left", id: a.memberId },
      { t: "room", hostId: b.memberId, locked: false },
    ]);
    expect(rooms.info(ROOM)?.hostId).toBe(b.memberId);
  });

  it("deletes the room when the last member leaves", () => {
    const { rooms } = setup();
    joinOk(rooms, "a");
    joinOk(rooms, "b");
    rooms.leave("a");
    expect(rooms.roomCount).toBe(1);
    expect(rooms.leave("b")).toEqual([]);
    expect(rooms.roomCount).toBe(0);
    expect(rooms.info(ROOM)).toBeNull();
  });

  it("relays signals only to members of the same room", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    const b = joinOk(rooms, "b");
    const x = joinOk(rooms, "x", OTHER);
    const data = { candidate: null };
    expect(rooms.signal("a", b.memberId, data)).toEqual([{ kind: "send", to: "b", msg: { t: "signal", from: a.memberId, data } }]);
    expect(rooms.signal("x", a.memberId, data)).toEqual([]);
    expect(rooms.signal("a", x.memberId, data)).toEqual([]);
    expect(rooms.signal("a", a.memberId, data)).toEqual([]);
    expect(sent(rooms.signal("nobody", a.memberId, data), "nobody")[0]).toMatchObject({ t: "error", code: "not_joined" });
  });

  it("broadcasts member state to everyone else", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    joinOk(rooms, "b");
    const muted = { ...state, muted: true };
    expect(rooms.updateState("a", muted)).toEqual([{ kind: "send", to: "b", msg: { t: "member-state", id: a.memberId, state: muted } }]);
  });

  it("lets a reconnecting member replace its stale presence and keep host", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    joinOk(rooms, "b");
    joinOk(rooms, "c");
    rooms.setLocked("a", true);
    // Room is full and locked, but "a2" carries a's resume token: its old socket is half-open.
    const r = rooms.join("a2", ROOM, "A", state, a.joined.resume);
    expect(r.ok).toBe(true);
    expect(r.effects).toContainEqual({ kind: "close", to: "a", reason: "replaced" });
    expect(sent(r.effects, "b").map((m) => m.t)).toEqual(["member-left", "room", "member-joined", "room"]);
    const info = rooms.info(ROOM)!;
    expect(info.members).toHaveLength(3);
    expect(info.hostId).toBe(r.ok ? r.memberId : null);
  });

  it("lets a recently dropped member back through a lock, but not after the grace period", () => {
    const now = { t: 0 };
    const { rooms } = setup(now);
    joinOk(rooms, "a");
    const b = joinOk(rooms, "b");
    rooms.setLocked("a", true);
    rooms.leave("b");
    now.t = 10_000;
    expect(rooms.join("b2", ROOM, "B", state, b.joined.resume).ok).toBe(true);
    // The token was consumed; a fresh one is issued on each join.
    rooms.leave("b2");
    now.t = 100_000;
    expect(rooms.join("b3", ROOM, "B", state, b.joined.resume)).toMatchObject({ ok: false, error: "locked" });
  });

  it("does not let a resume token from another room pass a lock", () => {
    const { rooms } = setup();
    const x = joinOk(rooms, "x", OTHER);
    rooms.leave("x");
    joinOk(rooms, "a");
    rooms.setLocked("a", true);
    expect(rooms.join("x2", ROOM, "X", state, x.joined.resume)).toMatchObject({ ok: false, error: "locked" });
  });

  it("moves a connection that joins again out of its previous room", () => {
    const { rooms } = setup();
    joinOk(rooms, "a");
    joinOk(rooms, "a", OTHER);
    expect(rooms.peek(ROOM).members).toBe(0);
    expect(rooms.peek(OTHER).members).toBe(1);
  });

  it("rate-limits repeated joins on the same socket without affecting new-socket reconnects", () => {
    const { rooms, now } = setup();
    joinOk(rooms, "b");
    let last = joinOk(rooms, "a");
    for (let i = 1; i < JOIN_BURST; i++) last = joinOk(rooms, "a", ROOM, null);
    // Over the burst: refused without leaving the room or notifying peers.
    const refused = rooms.join("a", ROOM, "A", state, null);
    expect(refused).toEqual({ ok: false, error: "slow_down", effects: [] });
    expect(rooms.memberOf("a")).toBe(last.memberId);
    expect(rooms.peek(ROOM).members).toBe(2);

    // Refills one join token after JOIN_REFILL_MS.
    now.t += JOIN_REFILL_MS - 1;
    expect(rooms.join("a", ROOM, "A", state, null)).toEqual({ ok: false, error: "slow_down", effects: [] });
    now.t += 1;
    const afterRefill = rooms.join("a", ROOM, "A", state, null);
    expect(afterRefill.ok).toBe(true);
    expect(rooms.join("a", ROOM, "A", state, null)).toEqual({ ok: false, error: "slow_down", effects: [] });

    // Legitimate reconnects use a fresh socket each time and stay unaffected even at the same timestamp.
    let token = afterRefill.ok ? tokenOf(afterRefill.effects, "a") : "";
    rooms.leave("a");
    for (let i = 0; i < JOIN_BURST + 5; i++) {
      const conn = `reconn-${i}`;
      const re = rooms.join(conn, ROOM, "A", state, token, true);
      expect(re.ok).toBe(true);
      token = tokenOf(re.effects, conn);
      rooms.leave(conn);
    }
  });
});

describe("Rooms chat", () => {
  const text = (t: string) => ({ kind: "text" as const, text: t });
  const chatOf = (effects: Effect[], to: string) => sent(effects, to).flatMap((m) => (m.t === "chat" ? [m.entry] : []));

  it("stamps a message and sends it to everyone, the sender included", () => {
    const { rooms, now } = setup({ t: 5000 });
    const a = joinOk(rooms, "a");
    joinOk(rooms, "b");
    const effects = rooms.chat("a", text("hi"));
    const entry = { seq: 1, from: a.memberId, name: "A", at: 5000, body: text("hi") };
    expect(chatOf(effects, "a")).toEqual([entry]);
    expect(chatOf(effects, "b")).toEqual([entry]);
    now.t = 6000;
    expect(chatOf(rooms.chat("b", text("yo")), "a").map((e) => [e.seq, e.name, e.at])).toEqual([[2, "B", 6000]]);
  });

  it("gives a late joiner the history, oldest first", () => {
    const { rooms } = setup();
    joinOk(rooms, "a");
    rooms.chat("a", text("one"));
    rooms.chat("a", text("two"));
    expect(joinOk(rooms, "b").joined.chat.map((e) => [e.seq, e.body])).toEqual([[1, text("one")], [2, text("two")]]);
  });

  it("forgets the history when the room empties, and restarts the sequence", () => {
    const { rooms } = setup();
    joinOk(rooms, "a");
    rooms.chat("a", text("gone soon"));
    rooms.leave("a");
    expect(joinOk(rooms, "b").joined.chat).toEqual([]);
    expect(chatOf(rooms.chat("b", text("fresh")), "b")[0]?.seq).toBe(1);
  });

  it("keeps the newest 100 entries", () => {
    const { rooms, now } = setup();
    joinOk(rooms, "a");
    for (let i = 1; i <= 130; i++) {
      now.t += 1000;
      rooms.chat("a", text(`m${i}`));
    }
    const history = joinOk(rooms, "b").joined.chat;
    expect(history).toHaveLength(CHAT_HISTORY);
    expect([history[0]?.seq, history.at(-1)?.seq]).toEqual([31, 130]);
  });

  it("keeps the serialized history within its byte budget", () => {
    const { rooms, now } = setup();
    joinOk(rooms, "a");
    // 2000 three-byte characters: about 6 KB per entry, so the byte budget binds before the count.
    for (let i = 0; i < 60; i++) {
      now.t += 1000;
      rooms.chat("a", text("€".repeat(MAX_CHAT_TEXT)));
    }
    const history = joinOk(rooms, "b").joined.chat;
    const bytes = history.reduce((n, e) => n + new TextEncoder().encode(JSON.stringify(e)).byteLength, 0);
    expect(history.length).toBe(43);
    expect(bytes).toBeLessThanOrEqual(CHAT_HISTORY_BYTES);
    expect(bytes + 6040).toBeGreaterThan(CHAT_HISTORY_BYTES);
    expect(history.at(-1)?.seq).toBe(60);
  });

  it("allows a burst of 10, then one message per second", () => {
    const { rooms, now } = setup({ t: 0 });
    joinOk(rooms, "a");
    for (let i = 0; i < 10; i++) expect(chatOf(rooms.chat("a", text(`${i}`)), "a")).toHaveLength(1);
    const slow = rooms.chat("a", text("too fast"));
    expect(slow).toEqual([{ kind: "send", to: "a", msg: { t: "error", code: "slow_down", message: "You're sending messages too fast." } }]);
    now.t = 999;
    expect(sent(rooms.chat("a", text("still too fast")), "a")[0]).toMatchObject({ code: "slow_down" });
    now.t = 1000;
    expect(chatOf(rooms.chat("a", text("ok")), "a")).toHaveLength(1);
    expect(sent(rooms.chat("a", text("no")), "a")[0]).toMatchObject({ code: "slow_down" });
    now.t = 60_000;
    for (let i = 0; i < 10; i++) expect(chatOf(rooms.chat("a", text(`${i}`)), "a")).toHaveLength(1);
    expect(sent(rooms.chat("a", text("eleventh")), "a")[0]).toMatchObject({ code: "slow_down" });
    expect(joinOk(rooms, "b").joined.chat.map((e) => e.seq)).toEqual(Array.from({ length: 21 }, (_, i) => i + 1));
  });

  it("refuses chat from a connection that has not joined", () => {
    const { rooms } = setup();
    expect(rooms.chat("ghost", text("hi"))).toEqual([{ kind: "send", to: "ghost", msg: { t: "error", code: "not_joined", message: "Join a room first." } }]);
  });
});

it("keeps chat and the lock when a member alone in the room replaces its half-open socket", () => {
  const { rooms } = setup();
  const a = joinOk(rooms, "a");
  rooms.chat("a", {kind:"text",text:"still here?"});
  rooms.setLocked("a", true);
  const back = joinOk(rooms, "a2", ROOM, a.joined.resume);
  expect(back.effects).toContainEqual({ kind: "close", to: "a", reason: "replaced" });
  expect(back.joined.chat.map((e) => e.body)).toEqual([{kind:"text",text:"still here?"}]);
  expect(back.joined.room).toMatchObject({ hostId: back.memberId, locked: true });
  expect(sent(rooms.chat("a2", {kind:"text",text:"next"}), "a2")).toMatchObject([{t:"chat",entry:{seq:2}}]);
});

it("carries chat rate limits through replacement and disconnected resume", () => {
  const { rooms } = setup();
  const a = joinOk(rooms, "a");
  joinOk(rooms, "b");
  for (let i=0; i<10; i++) rooms.chat("a", {kind:"text",text:"hello"});
  const c = joinOk(rooms, "c", ROOM, a.joined.resume);
  expect(sent(rooms.chat("c", {kind:"text",text:"blocked"}), "c")).toMatchObject([{t:"error",code:"slow_down"}]);
  rooms.leave("c");
  joinOk(rooms, "d", ROOM, c.joined.resume);
  expect(sent(rooms.chat("d", {kind:"text",text:"still blocked"}), "d")).toMatchObject([{t:"error",code:"slow_down"}]);
});

describe("keeping a member id across a drop", () => {
  it("gives a live tab its old id back when its socket already closed", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    joinOk(rooms, "b");
    const left = rooms.leave("a");
    expect(sent(left, "b")).toContainEqual({ t: "member-left", id: a.memberId });
    const back = rooms.join("a2", ROOM, "A", state, a.joined.resume, true);
    expect(back).toMatchObject({ ok: true, memberId: a.memberId });
    expect(sent(back.effects, "b")).toContainEqual({ t: "member-joined", member: { id: a.memberId, name: "A", state, session: expect.any(String) } });
    // The old token can only take that same place again (a retry after a lost `joined`): never a
    // second copy of the member beside it.
    const again = rooms.join("a3", ROOM, "A", state, a.joined.resume, true);
    expect(again).toMatchObject({ ok: true, memberId: a.memberId });
    expect(again.effects).toContainEqual({ kind: "close", to: "a2", reason: "replaced" });
    expect(rooms.info(ROOM)!.members.filter((m) => m.id === a.memberId)).toHaveLength(1);
  });

  it("gives a new id without keep (a reload), after the grace, or when the room emptied meanwhile", () => {
    const now = { t: 0 };
    const { rooms } = setup(now);
    const a = joinOk(rooms, "a");
    joinOk(rooms, "b");
    rooms.leave("a");
    expect(rooms.join("a2", ROOM, "A", state, a.joined.resume, false)).toMatchObject({ ok: true });
    expect(rooms.memberOf("a2")).not.toBe(a.memberId);

    const c = joinOk(rooms, "c");
    rooms.leave("c");
    now.t = 31_000;
    expect(rooms.join("c2", ROOM, "C", state, c.joined.resume, true)).toMatchObject({ ok: true });
    expect(rooms.memberOf("c2")).not.toBe(c.memberId);

    // Alone in a room that empties: it starts over, so the id isn't handed back.
    const x = joinOk(rooms, "x", OTHER);
    rooms.leave("x");
    expect(rooms.join("x2", OTHER, "X", state, x.joined.resume, true)).toMatchObject({ ok: true });
    expect(rooms.memberOf("x2")).not.toBe(x.memberId);
  });

  it("keeps the id over a half-open socket too, and spends the old token", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    joinOk(rooms, "b");
    rooms.setLocked("a", true);
    // "a" never closed; the same tab comes back on "a2".
    const back = rooms.join("a2", ROOM, "A", state, a.joined.resume, true);
    expect(back).toMatchObject({ ok: true, memberId: a.memberId });
    expect(back.effects).toContainEqual({ kind: "close", to: "a", reason: "replaced" });
    // The replacement's socket closes before its `joined` arrived: the client, still holding the old
    // token, gets that one departure back once, and both tokens are spent by it.
    const newToken = (sent(back.effects, "a2").find((m) => m.t === "joined") as Extract<ServerMessage, { t: "joined" }>).resume;
    rooms.leave("a2");
    expect(rooms.join("a3", ROOM, "A", state, a.joined.resume, true)).toMatchObject({ ok: true, memberId: a.memberId });
    rooms.leave("a3");
    // a3's own token would work, but neither of a2's does any more.
    expect(rooms.join("a4", ROOM, "A", state, newToken, true)).toMatchObject({ ok: false, error: "locked" });
  });

  it("tells friends the old id is gone when a rejoin doesn't keep it, before the new arrival", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    joinOk(rooms, "b");
    // Half-open socket, reloaded tab (no keep): the old presence is replaced under a new id.
    const reload = rooms.join("a2", ROOM, "A", state, a.joined.resume, false);
    expect(sent(reload.effects, "b").filter((m) => m.t === "member-left" || m.t === "member-joined")).toEqual([
      { t: "member-left", id: a.memberId, gone: true },
      { t: "member-joined", member: expect.objectContaining({ name: "A" }) },
    ]);

    // Socket already closed: friends were told it only dropped, then a reload comes back.
    rooms.leave("a2");
    const back = rooms.join("a3", ROOM, "A", state, tokenOf(reload.effects, "a2"), false);
    expect(back.ok && back.memberId).not.toBe(reload.ok && reload.memberId);
    expect(sent(back.effects, "b")).toEqual([
      { t: "member-left", id: reload.ok && reload.memberId, gone: true },
      { t: "member-joined", member: expect.objectContaining({ name: "A" }) },
    ]);
  });

  it("announces nothing gone when the id is kept, or when the rejoin doesn't get in", () => {
    let n = 0;
    const rooms = new Rooms({ now: () => 0, makeId: (bytes) => `id${String(++n).padStart(bytes, "0")}`, capacityOf: () => 2 });
    const a = joinOk(rooms, "a");
    joinOk(rooms, "b");
    const gone = (effects: Effect[]) => sent(effects, "b").filter((m) => m.t === "member-left" && m.gone);
    // Half-open socket, live tab: the same id comes straight back.
    const kept = rooms.join("a2", ROOM, "A", state, a.joined.resume, true);
    expect(kept).toMatchObject({ ok: true, memberId: a.memberId });
    expect(gone(kept.effects)).toEqual([]);
    // Dropped, then back with keep.
    rooms.leave("a2");
    const back = rooms.join("a3", ROOM, "A", state, tokenOf(kept.effects, "a2"), true);
    expect(back).toMatchObject({ ok: true, memberId: a.memberId });
    expect(gone(back.effects)).toEqual([]);
    // Dropped again, a stranger takes the seat, and a reload can't get in: it may still come back later.
    rooms.leave("a3");
    joinOk(rooms, "c");
    const full = rooms.join("a4", ROOM, "A", state, tokenOf(back.effects, "a3"), false);
    expect(full).toMatchObject({ ok: false, error: "full" });
    expect(full.effects).toEqual([]);
  });

  it("doesn't hand an id back into a new room at the same invite", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    rooms.leave("a"); // the room empties
    joinOk(rooms, "b"); // and starts again
    const back = rooms.join("a2", ROOM, "A", state, a.joined.resume, true);
    expect(back.ok && back.memberId).not.toBe(a.memberId);
  });

  it("announces no old id gone into a new room at the same invite", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    joinOk(rooms, "b");
    rooms.leave("a");
    rooms.leave("b"); // the room empties
    joinOk(rooms, "c"); // and starts again: nobody here knew a's id
    const back = rooms.join("a2", ROOM, "A", state, a.joined.resume, false);
    expect(sent(back.effects, "c").filter((m) => m.t === "member-left")).toEqual([]);
  });

  it("gives host back to a host who drops and returns under their id", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    const b = joinOk(rooms, "b");
    expect(sent(rooms.leave("a"), "b")).toContainEqual({ t: "room", hostId: b.memberId, locked: false });
    const back = rooms.join("a2", ROOM, "A", state, a.joined.resume, true);
    expect(back).toMatchObject({ ok: true, memberId: a.memberId });
    expect(sent(back.effects, "b")).toContainEqual({ t: "room", hostId: a.memberId, locked: false });
    expect(sent(back.effects, "a2")).toContainEqual(expect.objectContaining({ t: "joined", room: expect.objectContaining({ hostId: a.memberId }) }));
    expect(rooms.info(ROOM)!.hostId).toBe(a.memberId);
  });

  it("gives host back to the first of two hosts who drop in turn, whichever returns first", () => {
    for (const order of [["a", "b"], ["b", "a"]] as const) {
      const { rooms } = setup();
      const a = joinOk(rooms, "a");
      const b = joinOk(rooms, "b");
      const c = joinOk(rooms, "c");
      rooms.leave("a"); // b is host
      rooms.leave("b"); // c is host
      expect(rooms.info(ROOM)!.hostId).toBe(c.memberId);
      const tokens = { a: a.joined.resume, b: b.joined.resume };
      for (const who of order) expect(rooms.join(`${who}2`, ROOM, who.toUpperCase(), state, tokens[who], true)).toMatchObject({ ok: true });
      expect(rooms.info(ROOM)!.hostId).toBe(a.memberId);
    }
  });

  it("leaves host where it went for a host back under a new id, or a friend who wasn't host", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    const b = joinOk(rooms, "b");
    const c = joinOk(rooms, "c");
    // A reload (no keep) is a new arrival.
    rooms.leave("a");
    const reload = rooms.join("a2", ROOM, "A", state, a.joined.resume, false);
    expect(reload.ok && reload.memberId).not.toBe(a.memberId);
    expect(rooms.info(ROOM)!.hostId).toBe(b.memberId);
    // A friend who wasn't host comes back to the same host.
    rooms.leave("c");
    const back = rooms.join("c2", ROOM, "C", state, c.joined.resume, true);
    expect(back).toMatchObject({ ok: true, memberId: c.memberId });
    expect(sent(back.effects, "b").filter((m) => m.t === "room")).toEqual([]);
    expect(rooms.info(ROOM)!.hostId).toBe(b.memberId);
  });

  it("lets a retry with the previous token take its own place again, through a lock", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    joinOk(rooms, "b");
    rooms.setLocked("a", true);
    // The half-open replacement succeeds, but its `joined` is lost on the way.
    expect(rooms.join("a2", ROOM, "A", state, a.joined.resume, true)).toMatchObject({ ok: true, memberId: a.memberId });
    // The client retries with the token it still has.
    const retry = rooms.join("a3", ROOM, "A", state, a.joined.resume, true);
    expect(retry).toMatchObject({ ok: true, memberId: a.memberId });
    expect(retry.effects).toContainEqual({ kind: "close", to: "a2", reason: "replaced" });
    expect(rooms.info(ROOM)!.members).toHaveLength(2);
  });

  it("drops a signal meant for a session the member has since replaced", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    const b = joinOk(rooms, "b");
    const oldSession = b.joined.room.members.find((m) => m.id === b.memberId)!.session!;
    const data = { candidate: { candidate: "x" } };
    expect(sent(rooms.signal("a", b.memberId, data, oldSession), "b")).toHaveLength(1);
    rooms.leave("b");
    const back = rooms.join("b2", ROOM, "B", state, b.joined.resume, true);
    expect(back.ok && back.memberId).toBe(b.memberId);
    // A signal Ada sent before she saw Ben leave names his old session: it never reaches the new one.
    expect(sent(rooms.signal("a", b.memberId, data, oldSession), "b2")).toHaveLength(0);
    const newSession = (sent(back.effects, "a").find((m) => m.t === "member-joined") as Extract<ServerMessage, { t: "member-joined" }>).member.session!;
    expect(sent(rooms.signal("a", b.memberId, data, newSession), "b2")).toHaveLength(1);
    // An older client names no session: still relayed.
    expect(sent(rooms.signal("a", b.memberId, data), "b2")).toHaveLength(1);
    expect(a.memberId).toBeDefined();
  });
});

describe("leaving on purpose", () => {
  it("marks member-left as gone only for a deliberate leave", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    joinOk(rooms, "b");
    const c = joinOk(rooms, "c");
    expect(sent(rooms.leave("a", true), "b")).toContainEqual({ t: "member-left", id: a.memberId, gone: true });
    expect(sent(rooms.leave("c"), "b")).toContainEqual({ t: "member-left", id: c.memberId });
  });
});

describe("departures and new rooms at the same invite", () => {
  it("doesn't let a departed member past the lock of a room started again at the invite", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    rooms.leave("a"); // the room empties
    joinOk(rooms, "b"); // someone starts it again
    rooms.setLocked("b", true);
    expect(rooms.join("a2", ROOM, "A", state, a.joined.resume, true)).toMatchObject({ ok: false, error: "locked" });
  });

  it("lets a retry after a lost joined back in through the lock, on the dropped path too", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    joinOk(rooms, "b");
    rooms.setLocked("a", true);
    rooms.leave("a"); // a's socket closed
    expect(rooms.join("a2", ROOM, "A", state, a.joined.resume, true)).toMatchObject({ ok: true, memberId: a.memberId });
    // That joined never arrived; the client retries with the token it still has.
    expect(rooms.join("a3", ROOM, "A", state, a.joined.resume, true)).toMatchObject({ ok: true, memberId: a.memberId });
    expect(rooms.info(ROOM)!.members).toHaveLength(2);
  });
});

it("keeps a departure for later when the room is full right now", () => {
  const now = { t: 0 };
  let n = 0;
  const rooms = new Rooms({ now: () => now.t, makeId: (bytes) => `id${String(++n).padStart(bytes, "0")}`, capacityOf: () => 2 });
  const a = joinOk(rooms, "a");
  joinOk(rooms, "b");
  rooms.leave("a");
  joinOk(rooms, "c"); // takes the seat
  expect(rooms.join("a2", ROOM, "A", state, a.joined.resume, true)).toMatchObject({ ok: false, error: "full" });
  rooms.leave("c"); // the seat frees up within the grace
  expect(rooms.join("a3", ROOM, "A", state, a.joined.resume, true)).toMatchObject({ ok: true, memberId: a.memberId });
});

describe("the host removes someone", () => {
  it("lets only the host remove, never themselves, and ignores unknown ids", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    const b = joinOk(rooms, "b");
    expect(sent(rooms.remove("b", a.memberId), "b")).toEqual([{ t: "error", code: "not_host", message: expect.any(String) }]);
    expect(rooms.remove("a", a.memberId)).toEqual([]);
    expect(rooms.remove("a", "nobody-here" as typeof a.memberId)).toEqual([]);
    expect(rooms.remove("z", b.memberId)).toMatchObject([{ msg: { code: "not_joined" } }]);
    expect(rooms.info(ROOM)!.members.map((m) => m.id)).toEqual([a.memberId, b.memberId]);
  });

  it("tells them, closes their socket, and tells everyone else they're gone", () => {
    const { rooms } = setup();
    joinOk(rooms, "a");
    const b = joinOk(rooms, "b");
    joinOk(rooms, "c");
    const fx = rooms.remove("a", b.memberId);
    expect(fx.filter((e) => e.to === "b")).toEqual([
      { kind: "send", to: "b", msg: { t: "removed" } },
      { kind: "close", to: "b", reason: "removed" },
    ]);
    expect(sent(fx, "c")).toEqual([{ t: "member-left", id: b.memberId, gone: true }]);
    expect(sent(fx, "a")).toEqual([{ t: "member-left", id: b.memberId, gone: true }]);
    expect(rooms.info(ROOM)!.members).toHaveLength(2);
  });

  it("turns away their resume token, but a fresh join gets in unless the room is locked", () => {
    const { rooms } = setup();
    joinOk(rooms, "a");
    const b = joinOk(rooms, "b");
    rooms.remove("a", b.memberId);
    rooms.leave("b");
    expect(rooms.join("b2", ROOM, "B", state, b.joined.resume, true)).toMatchObject({ ok: false, error: "removed" });
    expect(rooms.join("b3", ROOM, "B", state, b.joined.resume)).toMatchObject({ ok: false, error: "removed" });
    const again = joinOk(rooms, "b4");
    expect(again.memberId).not.toBe(b.memberId);
    rooms.setLocked("a", true);
    rooms.remove("a", again.memberId);
    expect(rooms.join("b5", ROOM, "B", state, null)).toMatchObject({ ok: false, error: "locked" });
  });

  it("removes someone who is away, so they can't come back within the grace", () => {
    const { rooms } = setup();
    joinOk(rooms, "a");
    const b = joinOk(rooms, "b");
    joinOk(rooms, "c");
    rooms.leave("b"); // dropped: away, not gone
    const fx = rooms.remove("a", b.memberId);
    expect(sent(fx, "c")).toEqual([{ t: "member-left", id: b.memberId, gone: true }]);
    expect(rooms.join("b2", ROOM, "B", state, b.joined.resume, true)).toMatchObject({ ok: false, error: "removed" });
    // Someone already gone isn't announced twice.
    expect(rooms.remove("a", b.memberId)).toEqual([]);
  });

  it("bars someone whose reload raced the removal", () => {
    const { rooms } = setup();
    joinOk(rooms, "a");
    const b = joinOk(rooms, "b");
    joinOk(rooms, "c");
    rooms.leave("b", true); // the reload closes cleanly, and everyone already heard they're gone
    expect(rooms.remove("a", b.memberId)).toEqual([]);
    expect(rooms.join("b2", ROOM, "B", state, b.joined.resume, true)).toMatchObject({ ok: false, error: "removed" });
  });

  it("won't let a stand-in host remove the host who dropped", () => {
    const { rooms } = setup();
    const a = joinOk(rooms, "a");
    joinOk(rooms, "b");
    rooms.leave("a"); // b holds host until a is back
    expect(sent(rooms.remove("b", a.memberId), "b")).toEqual([{ t: "error", code: "not_host", message: expect.any(String) }]);
    expect(rooms.join("a2", ROOM, "A", state, a.joined.resume, true)).toMatchObject({ ok: true, memberId: a.memberId });
  });

  it.each(["connected", "away"])("rejects both resume tokens after removing someone who is %s and the grace expires", (presence) => {
    const { rooms, now } = setup();
    joinOk(rooms, "a");
    const previous = joinOk(rooms, "b");
    const current = joinOk(rooms, "b2", ROOM, previous.joined.resume);
    if (presence === "away") rooms.leave("b2");
    rooms.remove("a", current.memberId);
    now.t += RESUME_GRACE_MS + 1;
    rooms.sweep();
    expect(rooms.join("b3", ROOM, "B", state, current.joined.resume, true)).toMatchObject({ ok: false, error: "removed" });
    expect(rooms.join("b4", ROOM, "B", state, previous.joined.resume, true)).toMatchObject({ ok: false, error: "removed" });
  });

  it("doesn't carry the bar into a room started again at the invite", () => {
    const { rooms } = setup();
    joinOk(rooms, "a");
    const previous = joinOk(rooms, "b");
    const current = joinOk(rooms, "b2", ROOM, previous.joined.resume);
    rooms.remove("a", current.memberId);
    rooms.leave("a", true); // the room empties
    expect(rooms.join("b3", ROOM, "B", state, current.joined.resume)).toMatchObject({ ok: true });
    expect(rooms.join("b4", ROOM, "B", state, previous.joined.resume)).toMatchObject({ ok: true });
  });
});
