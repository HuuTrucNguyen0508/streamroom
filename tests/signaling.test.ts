import { describe, expect, it } from "vitest";
import { JOIN_BURST, Rooms } from "../src/server/rooms.ts";
import { SignalingSession, applyEffects, type EffectSocket } from "../src/server/signaling.ts";
import { isRoomId, MAX_MESSAGE_BYTES, newRoomId } from "../src/shared/protocol.ts";

const room = newRoomId();
const state = { muted: false, hasMic: true, share: null };
const join = (id = room, resume: string | null = null) => JSON.stringify({ t: "join", room: id, name: "Friend", state, resume });

function setup() {
  const rooms = new Rooms();
  const a = new SignalingSession(rooms, "a", room);
  const b = new SignalingSession(rooms, "b", room);
  return { rooms, a, b };
}

describe("shared Durable Object / Bun message handling", () => {
  it("rejects a join for another room before changing membership", () => {
    const { rooms, a } = setup();
    expect(a.receive(join(newRoomId()))).toMatchObject([{ kind: "send", msg: { code: "bad_request" } }]);
    expect(rooms.roomCount).toBe(0);
  });

  it("rejects binary, malformed and oversized UTF-8 messages", () => {
    const { a } = setup();
    for (const raw of [new ArrayBuffer(1), "{", "null"]) expect(a.receive(raw)).toMatchObject([{ msg: { code: "bad_request" } }]);
    expect(a.receive("é".repeat(MAX_MESSAGE_BYTES / 2 + 1))).toEqual([{ kind: "close", to: "a", reason: "message too large" }]);
  });

  it("enforces a per-connection rate window and accepts ping after it resets", () => {
    const { a } = setup();
    for (let i = 0; i < 200; i++) expect(a.receive('{"t":"ping"}', 2000)).toMatchObject([{ msg: { t: "pong" } }]);
    expect(a.receive('{"t":"ping"}', 2000)).toMatchObject([{ kind: "close", reason: "rate limit" }]);
    expect(a.receive('{"t":"ping"}', 3001)).toMatchObject([{ msg: { t: "pong" } }]);
  });

  it("preserves capacity, lock, resume replacement and host succession", () => {
    const { rooms, a, b } = setup();
    const first = a.receive(join()).find((e) => e.kind === "send" && e.msg.t === "joined");
    if (first?.kind !== "send" || first.msg.t !== "joined") throw new Error("no joined");
    b.receive(join());
    const c = new SignalingSession(rooms, "c", room);
    const d = new SignalingSession(rooms, "d", room);
    c.receive(join());
    expect(d.receive(join())).toMatchObject([{ msg: { code: "full" } }]);
    a.receive('{"t":"lock","locked":true}');
    rooms.leave("c");
    expect(d.receive(join())).toMatchObject([{ msg: { code: "locked" } }]);
    expect(d.receive(join(room, first.msg.resume))).toContainEqual({ kind: "close", to: "a", reason: "replaced" });
    expect(rooms.info(room)?.hostId).toBe(rooms.memberOf("d"));
    rooms.leave("d");
    expect(rooms.info(room)?.hostId).toBe(rooms.memberOf("b"));
    rooms.leave("b");
    expect(rooms.peek(room)).toEqual({ members: 0, max: 3, locked: false });
  });

  it("relays only to peers inside the same room", () => {
    const { rooms, a, b } = setup();
    a.receive(join()); b.receive(join());
    const other = newRoomId();
    expect(isRoomId(other)).toBe(true);
    new SignalingSession(rooms, "outsider", other).receive(join(other));
    const peer = rooms.memberOf("b");
    const outsider = rooms.memberOf("outsider");
    expect(a.receive(JSON.stringify({ t: "signal", to: peer, data: { candidate: null } }))).toMatchObject([{ kind: "send", to: "b", msg: { t: "signal" } }]);
    expect(a.receive(JSON.stringify({ t: "signal", to: outsider, data: { candidate: null } }))).toEqual([]);
  });

  it("refuses same-socket rejoin floods with slow_down without fanning out to peers", () => {
    const { rooms, a, b } = setup();
    b.receive(join());
    for (let i = 0; i < JOIN_BURST; i++) {
      expect(a.receive(join())).toContainEqual(expect.objectContaining({ kind: "send", to: "a", msg: expect.objectContaining({ t: "joined" }) }));
    }
    const idBefore = rooms.memberOf("a");
    expect(a.receive(join())).toEqual([
      { kind: "send", to: "a", msg: { t: "error", code: "slow_down", message: "You're rejoining too fast." } },
    ]);
    expect(rooms.memberOf("a")).toBe(idBefore);
  });
});

describe("removing someone", () => {
  it("removes a friend on the host's word, and answers their old token's reconnect as locked for older clients", () => {
    const { rooms, a, b } = setup();
    a.receive(join());
    const joined = b.receive(join()).find((e) => e.kind === "send" && e.msg.t === "joined");
    if (joined?.kind !== "send" || joined.msg.t !== "joined") throw new Error("no joined");
    expect(b.receive(JSON.stringify({ t: "remove", id: rooms.memberOf("a") }))).toMatchObject([{ msg: { code: "not_host" } }]);
    const fx = a.receive(JSON.stringify({ t: "remove", id: joined.msg.you }));
    expect(fx).toContainEqual({ kind: "send", to: "b", msg: { t: "removed" } });
    expect(fx).toContainEqual({ kind: "close", to: "b", reason: "removed" });
    expect(fx).toContainEqual({ kind: "send", to: "a", msg: { t: "member-left", id: joined.msg.you, gone: true } });
    expect(a.receive(JSON.stringify({ t: "remove", id: "not an id" }))).toMatchObject([{ msg: { code: "bad_request" } }]);
    rooms.leave("b");
    const back = new SignalingSession(rooms, "b2", room);
    expect(back.receive(JSON.stringify({ t: "join", room, name: "Friend", state, resume: joined.msg.resume, keep: true }))).toEqual([
      { kind: "send", to: "b2", msg: { t: "removed" } },
      { kind: "send", to: "b2", msg: { t: "error", code: "locked", message: "The host removed you from the room." } },
    ]);
    expect(rooms.info(room)?.members).toHaveLength(1);
  });

  it("delivers the removal before closing the socket", () => {
    const { rooms, a, b } = setup();
    a.receive(join());
    b.receive(join());
    const log: string[] = [];
    const socket = (name: string): EffectSocket => ({ readyState: 1, send: (d) => { log.push(`${name} ${JSON.parse(d).t}`); }, close: (code) => { log.push(`${name} close ${code}`); } });
    const sockets = new Map([["a", socket("a")], ["b", socket("b")]]);
    applyEffects(a.receive(JSON.stringify({ t: "remove", id: rooms.memberOf("b") })), sockets, rooms);
    expect(log).toEqual(["b removed", "a member-left", "b close 4000"]);
    expect(sockets.has("b")).toBe(false);
    expect(rooms.info(room)?.members).toHaveLength(1);
  });
});

describe("chat dispatch", () => {
  it("relays a valid chat message to the room and refuses a malformed one", () => {
    const { a, b } = setup();
    a.receive(join()); b.receive(join());
    expect(a.receive(JSON.stringify({ t: "chat", body: { kind: "text", text: "hi" } }))).toMatchObject([
      { kind: "send", to: "a", msg: { t: "chat", entry: { body: { kind: "text", text: "hi" } } } },
      { kind: "send", to: "b", msg: { t: "chat", entry: { body: { kind: "text", text: "hi" } } } },
    ]);
    expect(a.receive(JSON.stringify({ t: "chat", body: { kind: "text", text: "" } }))).toMatchObject([{ msg: { code: "bad_request" } }]);
  });
});

describe("effect delivery backpressure", () => {
  it("closes a socket and leaves its room when send drops a frame (status 0) or throws", () => {
    const { rooms, a, b } = setup();
    const closed: { conn: string; code?: number; reason?: string }[] = [];
    const received: { conn: string; msg: string }[] = [];
    const dropped: string[] = [];
    const makeSocket = (conn: string, send: (data: string) => number | void): EffectSocket => ({
      readyState: 1,
      send(data) {
        const res = send(data);
        if (res !== 0) received.push({ conn, msg: data });
        return res;
      },
      close(code, reason) { closed.push({ conn, code, reason }); },
    });

    // Socket b simulates Bun returning 0 on a dropped send; socket a succeeds (returns byte length).
    const sockets = new Map<string, EffectSocket>([
      ["a", makeSocket("a", (data) => data.length)],
      ["b", makeSocket("b", () => 0)],
    ]);
    applyEffects(a.receive(join()), sockets, rooms, (conn) => dropped.push(conn));
    applyEffects(b.receive(join()), sockets, rooms, (conn) => dropped.push(conn));

    // b's send of `joined` returned 0, so b must be closed, forgotten, and removed from the room.
    expect(closed).toEqual([{ conn: "b", code: 4000, reason: "backpressure" }]);
    expect(dropped).toEqual(["b"]);
    expect(sockets.has("b")).toBe(false);
    expect(rooms.memberOf("b")).toBeNull();
    // Socket a receives member-left without gone: true (so b keeps its resume grace).
    const aMsgs = received.filter((r) => r.conn === "a").map((r) => JSON.parse(r.msg) as { t: string; gone?: boolean });
    expect(aMsgs.some((m) => m.t === "member-left" && m.gone === undefined)).toBe(true);

    // Workers-style socket (returns undefined) and Bun backpressure-buffered (-1) stay open; throwing closes.
    const c = new SignalingSession(rooms, "c", room);
    const d = new SignalingSession(rooms, "d", room);
    sockets.set("c", makeSocket("c", () => undefined));
    sockets.set("d", makeSocket("d", () => { throw new Error("buffer full"); }));
    applyEffects(c.receive(join()), sockets, rooms);
    applyEffects(d.receive(join()), sockets, rooms);
    expect(sockets.has("c")).toBe(true);
    expect(sockets.has("d")).toBe(false);
    expect(rooms.memberOf("d")).toBeNull();
  });

  it("finishes delivering the current batch before applying leaves from dropped sockets", () => {
    // Repro 1: X's send drops while J joins. J must receive `joined` before `member-left(X)`.
    const rooms1 = new Rooms();
    const x = new SignalingSession(rooms1, "x", room);
    const j = new SignalingSession(rooms1, "j", room);
    let xFails = false;
    const jLog: { t: string; id?: string; hostId?: string }[] = [];
    const sockets1 = new Map<string, EffectSocket>([
      ["x", { readyState: 1, send: (d) => (xFails ? 0 : d.length), close() {} }],
      ["j", { readyState: 1, send: (d) => { jLog.push(JSON.parse(d)); return d.length; }, close() {} }],
    ]);
    applyEffects(x.receive(join()), sockets1, rooms1);
    const xId = rooms1.memberOf("x")!;
    xFails = true;
    applyEffects(j.receive(join()), sockets1, rooms1);
    expect(jLog.map((m) => m.t)).toEqual(["joined", "member-left", "room"]);
    expect(jLog[1]?.id).toBe(xId);
    expect(jLog[2]?.hostId).toBe(rooms1.memberOf("j"));

    // Repro 2: Host X's send drops during a broadcast. A and B must get stale room(hostId=X)
    // before member-left(X) and the handoff room(hostId=A), so A ends up as host.
    const rooms2 = new Rooms();
    const hx = new SignalingSession(rooms2, "hx", room);
    const ma = new SignalingSession(rooms2, "ma", room);
    const mb = new SignalingSession(rooms2, "mb", room);
    let hxFails = false;
    let hxSends = 0;
    const aLog: { t: string; id?: string; hostId?: string }[] = [];
    const bLog: { t: string; id?: string; hostId?: string }[] = [];
    const sockets2 = new Map<string, EffectSocket>([
      ["hx", { readyState: 1, send: (d) => { hxSends++; return hxFails ? 0 : d.length; }, close() {} }],
      ["ma", { readyState: 1, send: (d) => { aLog.push(JSON.parse(d)); return d.length; }, close() {} }],
      ["mb", { readyState: 1, send: (d) => { bLog.push(JSON.parse(d)); return d.length; }, close() {} }],
    ]);
    applyEffects(hx.receive(join()), sockets2, rooms2);
    applyEffects(ma.receive(join()), sockets2, rooms2);
    applyEffects(mb.receive(join()), sockets2, rooms2);
    const hxId = rooms2.memberOf("hx")!;
    const aId = rooms2.memberOf("ma")!;
    aLog.length = 0;
    bLog.length = 0;
    hxFails = true;
    hxSends = 0;
    // Also verify a dropped socket is skipped for subsequent sends in the same batch.
    applyEffects(
      [...hx.receive('{"t":"lock","locked":true}'), { kind: "send", to: "hx", msg: { t: "pong" } }],
      sockets2,
      rooms2,
    );
    expect(hxSends).toBe(1);
    for (const log of [aLog, bLog]) {
      expect(log.map((m) => m.t)).toEqual(["room", "member-left", "room"]);
      expect(log[0]?.hostId).toBe(hxId);
      expect(log[1]?.id).toBe(hxId);
      expect(log[2]?.hostId).toBe(aId);
    }

    // Cascading drops still leave in order, and recursion depth is bounded even if onDrop re-adds a failing socket.
    const rooms3 = new Rooms({ maxMembers: 10 });
    const sockets3 = new Map<string, EffectSocket>();
    const s0 = new SignalingSession(rooms3, "s0", room);
    sockets3.set("s0", { readyState: 1, send: (d) => d.length, close() {} });
    applyEffects(s0.receive(join()), sockets3, rooms3);
    let seq = 0;
    const addFailing = () => {
      const id = `f${++seq}`;
      sockets3.set(id, { readyState: 1, send: () => 0, close() {} });
      rooms3.join(id, room, id, state, null);
      return id;
    };
    const first = addFailing();
    expect(() => applyEffects(
      [{ kind: "send", to: first, msg: { t: "pong" } }],
      sockets3,
      rooms3,
      () => { addFailing(); },
    )).not.toThrow();
    expect(seq).toBeLessThanOrEqual(40);
  });
});
