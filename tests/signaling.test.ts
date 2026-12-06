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
});
