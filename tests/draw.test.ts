import { describe, expect, it } from "vitest";
import type { MemberId } from "../src/shared/protocol.ts";
import {
  Draw,
  INK_RATE,
  MAX_FRAME,
  MAX_INK_FRAME,
  MAX_PINGS,
  PING_EVERY_MS,
  PING_MS,
  PING_RECEIVE_GAP_MS,
  POINTER_IDLE_MS,
  SNAPSHOT_BUFFER,
  colorFor,
  contentRect,
  encodeDraw,
  parseDraw,
  type Channel,
  type DrawEvent,
  type DrawMessage,
} from "../src/web/rtc/draw.ts";
import {
  InkBoard,
  MAX_AUTHOR_POINTS,
  MAX_AUTHOR_STROKES,
  MAX_BOARD_POINTS,
  MAX_STROKE_POINTS,
  SNAPSHOT_POINTS,
  snapshotOps,
} from "../src/web/rtc/ink.ts";
import { isUndoKey } from "../src/web/ui/keys.ts";
import { LINE_EVERY_MS, PenPacer } from "../src/web/ui/DrawLayer.tsx";

const host = "hostmember1" as MemberId;
const alice = "alicemember" as MemberId;
const bob = "bobmember01" as MemberId;

describe("parseDraw", () => {
  it("round-trips every message", () => {
    for (const msg of [
      { t: "hi", v: 2 },
      { t: "move", s: host, x: 0.25, y: 0.75 },
      { t: "leave", s: host },
      { t: "ping", s: host, x: 0.4, y: 0.6 },
      { t: "down", s: host, v: "stream-1", g: 3, x: 0, y: 1 },
      { t: "line", s: host, v: "stream-1", g: 3, x: 0.5, y: 0.5 },
      { t: "up", s: host, v: "stream-1", g: 3 },
      { t: "undo", s: host, v: "stream-1" },
      { t: "clear", s: host, v: "stream-1" },
      { t: "begin", v: "stream-1" },
      { t: "end", v: "stream-1" },
      { t: "reject", v: "stream-1", g: 9 },
      { t: "ink", v: "stream-1", a: alice, m: { t: "down", g: 1, x: 0.1, y: 0.2 } },
      { t: "ink", v: "stream-1", a: alice, m: { t: "wipe" } },
      { t: "ink", v: "stream-1", a: alice, m: { t: "pts", g: 1, n: 1, p: [0.1, 0.2, 0.3, 0.4] } },
      { t: "ink", v: "stream-1", a: alice, m: { t: "pts", g: 1, p: [0.5, 0.5] } },
    ] as DrawMessage[]) {
      expect(parseDraw(encodeDraw(msg))).toEqual(msg);
    }
  });

  it("clamps and rounds coordinates", () => {
    expect(parseDraw(JSON.stringify({ t: "move", s: host, x: -3, y: 9 }))).toEqual({ t: "move", s: host, x: 0, y: 1 });
    expect(encodeDraw({ t: "move", s: host, x: 0.123456789, y: 1.5 })).toBe(JSON.stringify({ t: "move", s: host, x: 0.1235, y: 1 }));
    expect(encodeDraw({ t: "ink", v: "s", a: alice, m: { t: "pts", g: 1, n: 1, p: [0.123456, 2] } })).toContain("[0.1235,1]");
  });

  it("refuses junk, old stroke messages and oversized frames", () => {
    expect(parseDraw("{")).toBeNull();
    expect(parseDraw(42)).toBeNull();
    expect(parseDraw(JSON.stringify(null))).toBeNull();
    expect(parseDraw(JSON.stringify({ t: "move", s: "not a member!", x: 0, y: 0 }))).toBeNull();
    expect(parseDraw(JSON.stringify({ t: "ping", s: host }))).toBeNull();
    expect(parseDraw(JSON.stringify({ t: "hi", v: 1 }))).toBeNull();
    expect(parseDraw(JSON.stringify({ t: "hi", v: 2.5 }))).toBeNull();
    // Strokes before ink stayed had no stream or gesture.
    expect(parseDraw(JSON.stringify({ t: "down", s: host, x: 0, y: 0 }))).toBeNull();
    expect(parseDraw(JSON.stringify({ t: "down", s: host, v: "s", g: 0, x: 0, y: 0 }))).toBeNull();
    expect(parseDraw(JSON.stringify({ t: "down", s: host, v: "s", g: 1.5, x: 0, y: 0 }))).toBeNull();
    expect(parseDraw(JSON.stringify({ t: "undo", s: host, v: "" }))).toBeNull();
    expect(parseDraw(JSON.stringify({ t: "begin", v: "x".repeat(129) }))).toBeNull();
    // A submission can't wipe, and only the owner's broadcasts carry points.
    expect(parseDraw(JSON.stringify({ t: "wipe", s: host, v: "s" }))).toBeNull();
    expect(parseDraw(JSON.stringify({ t: "ink", v: "s", a: alice, m: { t: "pts", g: 1, p: [0.1] } }))).toBeNull();
    expect(parseDraw(JSON.stringify({ t: "ink", v: "s", a: alice, m: { t: "pts", g: 1, n: 2, p: [0.1, 0.1] } }))).toBeNull();
    expect(parseDraw(JSON.stringify({ t: "ink", v: "s", a: alice, m: { t: "pts", g: 1, p: Array(SNAPSHOT_POINTS * 2 + 2).fill(0.5) } }))).toBeNull();
    expect(parseDraw(JSON.stringify({ t: "up", s: host, v: "s", g: 1, pad: "x".repeat(MAX_FRAME) }))).toBeNull();
    const bigPts = JSON.stringify({ t: "ink", v: "s", a: alice, m: { t: "pts", g: 1, p: Array(SNAPSHOT_POINTS * 2).fill(0.1234) } });
    expect(bigPts.length).toBeGreaterThan(MAX_FRAME);
    expect(bigPts.length).toBeLessThanOrEqual(MAX_INK_FRAME);
    expect(parseDraw(bigPts)).not.toBeNull();
    expect(parseDraw(JSON.stringify({ t: "ink", v: "s", a: alice, m: { t: "pts", g: 1, p: [0.1, 0.1] }, pad: "x".repeat(MAX_INK_FRAME) }))).toBeNull();
  });
});

describe("InkBoard", () => {
  const stroke = (b: InkBoard, a: MemberId, g: number, n = 2) => {
    b.apply(a, { t: "down", g, x: 0.1, y: 0.1 });
    for (let i = 1; i < n; i++) b.apply(a, { t: "line", g, x: 0.2, y: 0.2 });
    b.apply(a, { t: "up", g });
  };

  it("keeps strokes in the order they began, across authors", () => {
    const b = new InkBoard();
    b.apply(alice, { t: "down", g: 1, x: 0.1, y: 0.1 });
    stroke(b, bob, 1);
    b.apply(alice, { t: "line", g: 1, x: 0.3, y: 0.3 });
    b.apply(alice, { t: "up", g: 1 });
    expect(b.strokes.map((s) => [s.a, s.points])).toEqual([
      [alice, [0.1, 0.1, 0.3, 0.3]],
      [bob, [0.1, 0.1, 0.2, 0.2]],
    ]);
  });

  it("only starts strokes on down: points and ups for another gesture go nowhere", () => {
    const b = new InkBoard();
    expect(b.apply(alice, { t: "line", g: 1, x: 0.3, y: 0.3 })).toBe("ignored");
    expect(b.apply(alice, { t: "up", g: 1 })).toBe("ignored");
    b.apply(alice, { t: "down", g: 2, x: 0, y: 0 });
    expect(b.apply(alice, { t: "line", g: 1, x: 0.3, y: 0.3 })).toBe("ignored");
    expect(b.apply(bob, { t: "line", g: 2, x: 0.3, y: 0.3 })).toBe("ignored");
    expect(b.strokes).toHaveLength(1);
    // A new down ends the author's stroke in progress.
    b.apply(alice, { t: "down", g: 3, x: 0.5, y: 0.5 });
    expect(b.strokes.map((s) => s.open)).toEqual([false, true]);
  });

  it("undoes the newest stroke, clears one author, and wipes everyone", () => {
    const b = new InkBoard();
    stroke(b, alice, 1);
    stroke(b, bob, 1);
    stroke(b, alice, 2);
    expect(b.apply(alice, { t: "undo" })).toBe("applied");
    expect(b.strokes.map((s) => `${s.a}:${s.g}`)).toEqual([`${alice}:1`, `${bob}:1`]);
    expect(b.apply(alice, { t: "clear" })).toBe("applied");
    expect(b.strokes.map((s) => s.a)).toEqual([bob]);
    expect(b.apply(alice, { t: "clear" })).toBe("ignored");
    expect(b.apply(alice, { t: "undo" })).toBe("ignored");
    expect(b.apply(alice, { t: "wipe" })).toBe("applied");
    expect(b.empty).toBe(true);
  });

  it("holds an author to their stroke and point budget, and gives it back on undo", () => {
    const b = new InkBoard();
    for (let g = 1; g <= MAX_AUTHOR_STROKES; g++) stroke(b, alice, g, 1);
    expect(b.apply(alice, { t: "down", g: 999, x: 0, y: 0 })).toBe("rejected");
    // Someone else still has room.
    expect(b.apply(bob, { t: "down", g: 1, x: 0, y: 0 })).toBe("applied");
    b.apply(alice, { t: "undo" });
    expect(b.apply(alice, { t: "down", g: 1000, x: 0, y: 0 })).toBe("applied");

    const long = new InkBoard();
    long.apply(alice, { t: "down", g: 1, x: 0, y: 0 });
    for (let i = 0; i < MAX_STROKE_POINTS + 10; i++) long.apply(alice, { t: "line", g: 1, x: 0.5, y: 0.5 });
    expect(long.strokes[0]!.points).toHaveLength(MAX_STROKE_POINTS * 2);

    const many = new InkBoard();
    let g = 1;
    for (; many.strokes.reduce((n, s) => n + s.points.length / 2, 0) < MAX_AUTHOR_POINTS; g++) stroke(many, alice, g, MAX_STROKE_POINTS);
    expect(many.strokes.reduce((n, s) => n + s.points.length / 2, 0)).toBe(MAX_AUTHOR_POINTS);
    expect(many.apply(alice, { t: "down", g, x: 0, y: 0 })).toBe("rejected");
    many.apply(alice, { t: "clear" });
    expect(many.apply(alice, { t: "down", g: g + 1, x: 0, y: 0 })).toBe("applied");
  });

  it("caps the whole board, departed authors included, and frees room on erase", () => {
    const b = new InkBoard();
    const authors = Array.from({ length: 6 }, (_, i) => `author${String(i).padStart(5, "0")}` as MemberId);
    for (const a of authors.slice(0, 5)) for (let g = 1; g <= 3; g++) stroke(b, a, g, 3500);
    const total = () => b.strokes.reduce((n, s) => n + s.points.length / 2, 0);
    expect(total()).toBe(MAX_BOARD_POINTS);
    const late = authors[5]!;
    expect(b.apply(late, { t: "down", g: 1, x: 0, y: 0 })).toBe("rejected");
    b.apply(authors[0]!, { t: "undo" });
    expect(b.apply(late, { t: "down", g: 1, x: 0, y: 0 })).toBe("applied");
  });

  it("rebuilds itself from its snapshot, open stroke included, in small enough frames", () => {
    const b = new InkBoard();
    stroke(b, alice, 1, 600);
    stroke(b, bob, 4, 3);
    b.apply(alice, { t: "down", g: 2, x: 0.9, y: 0.9 });
    b.apply(alice, { t: "line", g: 2, x: 0.8, y: 0.8 });
    const ops = snapshotOps(b.strokes, (_a, m) => JSON.stringify(m).length <= 1500);
    for (const { m } of ops) {
      if (m.t === "pts") expect(m.p.length / 2).toBeLessThanOrEqual(SNAPSHOT_POINTS);
      expect(JSON.stringify(m).length).toBeLessThanOrEqual(1500);
    }
    // The open stroke has no "up".
    expect(ops.at(-1)).toEqual({ a: alice, m: { t: "pts", g: 2, n: 1, p: [0.9, 0.9, 0.8, 0.8] } });
    const copy = new InkBoard();
    for (const { a, m } of ops) copy.apply(a, m);
    expect(copy.strokes).toEqual(b.strokes);
  });

  it("leaves an open stroke untouched when a new down is rejected for budget", () => {
    const b = new InkBoard();
    for (let g = 1; g < MAX_AUTHOR_STROKES; g++) stroke(b, alice, g, 1);
    expect(b.apply(alice, { t: "down", g: MAX_AUTHOR_STROKES, x: 0.2, y: 0.2 })).toBe("applied");
    expect(b.open(alice)?.g).toBe(MAX_AUTHOR_STROKES);
    expect(b.apply(alice, { t: "down", g: MAX_AUTHOR_STROKES + 1, x: 0.3, y: 0.3 })).toBe("rejected");
    expect(b.open(alice)?.g).toBe(MAX_AUTHOR_STROKES);
    expect(b.apply(alice, { t: "line", g: MAX_AUTHOR_STROKES, x: 0.4, y: 0.4 })).toBe("applied");
    expect(b.open(alice)?.points).toEqual([0.2, 0.2, 0.4, 0.4]);
  });

  it("requires strictly increasing gesture ids per author and ignores repeats without mutating open strokes", () => {
    const b = new InkBoard();
    expect(b.apply(alice, { t: "down", g: 5, x: 0.1, y: 0.1 })).toBe("applied");
    expect(b.apply(alice, { t: "down", g: 5, x: 0.2, y: 0.2 })).toBe("ignored");
    expect(b.apply(alice, { t: "down", g: 3, x: 0.2, y: 0.2 })).toBe("ignored");
    expect(b.open(alice)?.g).toBe(5);
    expect(b.apply(alice, { t: "up", g: 5 })).toBe("applied");
    expect(b.apply(alice, { t: "down", g: 5, x: 0.3, y: 0.3 })).toBe("ignored");
    expect(b.apply(alice, { t: "undo" })).toBe("applied");
    // Even after undo, an old gesture id cannot be reused on the same board.
    expect(b.apply(alice, { t: "down", g: 5, x: 0.3, y: 0.3 })).toBe("ignored");
    expect(b.apply(alice, { t: "down", g: 6, x: 0.3, y: 0.3 })).toBe("applied");
  });
});

// ---------------------------------------------------------------------------
// A room of Draws joined by fake data channels. Messages wait in flight until `flush`.

class End implements Channel {
  readyState: RTCDataChannelState = "open";
  bufferedAmount = 0;
  sent: string[] = [];
  failSend = false;
  failWhen: ((msg: DrawMessage) => boolean) | null = null;
  closed = false;
  peer!: End;
  inbox: string[] = [];
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: Event) => void) | null = null;
  onopen: ((ev: Event) => void) | null = null;
  send(data: string) {
    if (this.readyState !== "open" || this.failSend || this.failWhen?.(JSON.parse(data) as DrawMessage)) {
      throw new DOMException("buffer full", "OperationError");
    }
    this.sent.push(data);
    this.peer.inbox.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = "closed";
  }
  deliver(): boolean {
    const data = this.inbox.shift();
    if (data === undefined) return false;
    this.onmessage?.({ data } as MessageEvent);
    return true;
  }
}

function pair(): [End, End] {
  const a = new End();
  const b = new End();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

interface Member {
  id: MemberId;
  draw: Draw;
  events: DrawEvent[];
  /** The stream this member shares, or null. */
  stream: string | null;
  ends: Map<MemberId, End>;
  reopened: MemberId[];
}

function room(ids: MemberId[]) {
  let now = 0;
  const timers: (() => void)[] = [];
  const members = new Map<MemberId, Member>();
  for (const id of ids) {
    const m: Member = { id, draw: null as unknown as Draw, events: [], stream: null, ends: new Map(), reopened: [] };
    m.draw = new Draw({
      selfId: () => m.id,
      now: () => now,
      reopen: (who) => m.reopened.push(who),
      setTimeout: (fn) => {
        timers.push(fn);
        return fn;
      },
      clearTimeout: (handle) => {
        const idx = timers.indexOf(handle as () => void);
        if (idx !== -1) timers.splice(idx, 1);
      },
    });
    m.draw.onEvent((e) => m.events.push(e));
    members.set(id, m);
  }
  const get = (id: MemberId) => members.get(id)!;
  /** Everyone learns from signaling who shares which stream. */
  const signal = () => {
    for (const m of members.values()) {
      const advertised = new Map([...members.values()].filter((o) => o !== m).map((o) => [o.id, o.stream] as const));
      m.draw.sync(m.id, m.stream, advertised);
    }
  };
  /** Signaling for one member only, as it would arrive there. */
  const signalAt = (at: MemberId) => {
    const m = get(at);
    m.draw.sync(m.id, m.stream, new Map([...members.values()].filter((o) => o !== m).map((o) => [o.id, o.stream] as const)));
  };
  const connect = (a: MemberId, b: MemberId, state: RTCDataChannelState = "open") => {
    const [ea, eb] = pair();
    ea.readyState = eb.readyState = state;
    get(a).ends.set(b, ea);
    get(b).ends.set(a, eb);
    get(a).draw.channel(b, ea);
    get(b).draw.channel(a, eb);
    return [ea, eb] as const;
  };
  const flush = () => {
    for (let busy = true; busy; ) {
      busy = false;
      for (const m of members.values()) for (const end of m.ends.values()) while (end.deliver()) busy = true;
    }
  };
  const strokes = (at: MemberId, share: MemberId) => get(at).draw.scene(share, now).strokes.map((s) => `${s.author}:${s.points.join(",")}`);
  return { get, signal, signalAt, connect, flush, strokes, timers, tick: (ms: number) => (now += ms), now: () => now };
}

/** Draw a whole stroke through the pen API. */
function draw(d: Draw, share: MemberId, pts: [number, number][]) {
  const pen = d.penDown(share, ...pts[0]!);
  if (!pen.ok) return pen;
  for (const p of pts.slice(1)) d.penLine(pen.gesture, ...p);
  d.penUp(pen.gesture);
  return pen;
}

describe("Draw: the owner sequences its share's ink", () => {
  const setup = () => {
    const r = room([host, alice, bob]);
    r.connect(host, alice);
    r.connect(host, bob);
    r.connect(alice, bob);
    r.get(host).stream = "screen-1";
    r.signal();
    r.flush();
    return r;
  };

  it("lands two authors and the owner's wipe in the owner's order on every board", () => {
    const r = setup();
    draw(r.get(alice).draw, host, [[0.1, 0.1], [0.2, 0.2]]);
    draw(r.get(bob).draw, host, [[0.5, 0.5], [0.6, 0.6]]);
    // The owner wipes before either friend's stroke reaches it: both arrive after, and both stay.
    r.get(host).draw.wipe();
    r.flush();
    const expected = [`${alice}:0.1,0.1,0.2,0.2`, `${bob}:0.5,0.5,0.6,0.6`];
    for (const at of [host, alice, bob]) expect(r.strokes(at, host)).toEqual(expected);
    r.get(host).draw.wipe();
    r.flush();
    for (const at of [host, alice, bob]) expect(r.strokes(at, host)).toEqual([]);
  });

  it("keeps everyone's copy identical when undo, clear and strokes race", () => {
    const r = setup();
    draw(r.get(alice).draw, host, [[0.1, 0.1], [0.11, 0.11]]);
    draw(r.get(alice).draw, host, [[0.2, 0.2]]);
    r.flush();
    draw(r.get(bob).draw, host, [[0.3, 0.3]]);
    r.get(alice).draw.undo(host);
    draw(r.get(host).draw, host, [[0.9, 0.9]]);
    r.get(bob).draw.clearMine(host);
    r.flush();
    const owner = r.strokes(host, host);
    expect(owner).toEqual([`${alice}:0.1,0.1,0.11,0.11`, `${host}:0.9,0.9`]);
    expect(r.strokes(alice, host)).toEqual(owner);
    expect(r.strokes(bob, host)).toEqual(owner);
  });

  it("never fades ink: strokes stay put an hour later, pointers and pings still go", () => {
    const r = setup();
    draw(r.get(alice).draw, host, [[0.1, 0.1], [0.2, 0.2]]);
    r.get(alice).draw.send({ t: "ping", s: host, x: 0.5, y: 0.5 });
    r.flush();
    expect(r.get(bob).draw.scene(host, r.now()).pointers.map((p) => p.author)).toEqual([alice]);
    r.tick(60 * 60 * 1000);
    const scene = r.get(bob).draw.scene(host, r.now());
    expect(scene.strokes).toHaveLength(1);
    expect(scene.pointers).toEqual([]);
    expect(scene.pings).toEqual([]);
    expect(scene.live).toBe(false);
  });

  it("refuses ink past the budget, telling only its author", () => {
    const r = setup();
    for (let i = 0; i < MAX_AUTHOR_STROKES; i++) {
      r.tick(100);
      draw(r.get(alice).draw, host, [[0.5, 0.5]]);
      r.flush();
    }
    r.tick(100);
    const aliceEnd = r.get(alice).ends.get(host)!;
    const bobHeard = r.get(bob).events.length;
    r.get(alice).draw.penDown(host, 0.4, 0.4);
    // The owner answers Alice alone.
    r.get(host).ends.get(alice)!.deliver();
    expect(aliceEnd.inbox.map((d) => JSON.parse(d).t)).toEqual(["reject"]);
    r.flush();
    expect(r.get(alice).events.filter((e) => e.k === "rejected")).toEqual([{ k: "rejected", share: host }]);
    expect(r.get(bob).events.length).toBe(bobHeard);
    expect(r.get(bob).ends.get(host)!.sent.map((d) => JSON.parse(d).t)).toEqual(["hi"]);
    // Her refused stroke shows nowhere, her own screen included.
    expect(r.strokes(alice, host)).toHaveLength(MAX_AUTHOR_STROKES);
    // Undo makes room.
    r.get(alice).draw.undo(host);
    r.flush();
    expect(draw(r.get(alice).draw, host, [[0.4, 0.4]]).ok).toBe(true);
    r.flush();
    expect(r.strokes(bob, host)).toHaveLength(MAX_AUTHOR_STROKES);
  });

  it("refuses the owner's own ink past its budget, with the same notice", () => {
    const r = setup();
    for (let i = 0; i < MAX_AUTHOR_STROKES; i++) {
      r.tick(100);
      draw(r.get(host).draw, host, [[0.5, 0.5]]);
    }
    r.tick(100);
    expect(r.get(host).draw.penDown(host, 0.1, 0.1)).toEqual({ ok: false, why: "full" });
    expect(r.get(host).events.filter((e) => e.k === "rejected")).toEqual([{ k: "rejected", share: host }]);
  });

  it("refuses a stroke drawn on a stream the owner no longer shows", () => {
    const r = setup();
    const alicePen = r.get(alice).draw.penDown(host, 0.1, 0.1);
    expect(alicePen.ok).toBe(true);
    // The owner starts a new stream before Alice's stroke arrives.
    r.get(host).stream = "screen-2";
    r.signalAt(host);
    r.flush();
    expect(r.strokes(host, host)).toEqual([]);
    // Alice's stale stroke came back refused, and isn't painted any more.
    expect(r.strokes(alice, host)).toEqual([]);
    expect(r.get(alice).events.some((e) => e.k === "rejected")).toBe(false);
    r.signal();
    expect(draw(r.get(alice).draw, host, [[0.3, 0.3]]).ok).toBe(true);
    r.flush();
    expect(r.strokes(bob, host)).toEqual([`${alice}:0.3,0.3`]);
  });

  it("drops a flood of points past the rate, but never the ends of strokes", () => {
    const r = setup();
    const pen = r.get(alice).draw.penDown(host, 0, 0);
    if (!pen.ok) throw new Error("pen");
    for (let i = 0; i < INK_RATE * 2; i++) r.get(alice).draw.penLine(pen.gesture, (i % 100) / 100, 0.5);
    r.get(alice).draw.penUp(pen.gesture);
    r.flush();
    const stroke = r.get(bob).draw.scene(host, r.now()).strokes[0]!;
    // The down and the first INK_RATE - 1 points: INK_RATE submissions in that second.
    expect(stroke.points.length / 2).toBe(INK_RATE);
    // The "up" went through: a new stroke starts cleanly, a second later.
    r.tick(1000);
    expect(draw(r.get(alice).draw, host, [[0.9, 0.9]]).ok).toBe(true);
    r.flush();
    expect(r.strokes(bob, host)).toHaveLength(2);
  });

  it("ignores submissions for a share that isn't the receiver's", () => {
    const r = setup();
    r.get(alice).ends.get(bob)!.send(encodeDraw({ t: "down", s: bob, v: "screen-1", g: 1, x: 0.5, y: 0.5 }));
    r.flush();
    expect(r.get(bob).draw.scene(bob, 0).strokes).toEqual([]);
  });

  it("takes persistent ink for a share only from that share's owner", () => {
    const r = setup();
    r.get(alice).ends.get(bob)!.send(encodeDraw({ t: "ink", v: "screen-1", a: alice, m: { t: "down", g: 1, x: 0.5, y: 0.5 } }));
    r.get(alice).ends.get(bob)!.send(encodeDraw({ t: "begin", v: "screen-1" }));
    r.flush();
    expect(r.strokes(bob, host)).toEqual([]);
    // That "begin" made a board for Alice's share, but she advertises none, so nothing shows.
    expect(r.strokes(bob, alice)).toEqual([]);
  });

  it("rate-limits down floods across channel replacement and caps reject replies while keeping undo/clear available", () => {
    const r = setup();
    const aliceToHost = r.get(alice).ends.get(host)!;
    const hostToAlice = r.get(host).ends.get(alice)!;
    const hostToBob = r.get(host).ends.get(bob)!;
    hostToAlice.sent.length = 0;
    hostToBob.sent.length = 0;
    // Flood 200 down+undo pairs in 0 ms.
    for (let g = 1; g <= 200; g++) {
      aliceToHost.send(encodeDraw({ t: "down", s: host, v: "screen-1", g, x: 0.5, y: 0.5 }));
      aliceToHost.send(encodeDraw({ t: "undo", s: host, v: "screen-1" }));
    }
    r.flush();
    // Broadcasts to Bob are bounded (at most 20 starts + 20 undos), and reject replies to Alice are bounded too.
    expect(hostToBob.sent.length).toBeLessThanOrEqual(40);
    const rejects = hostToAlice.sent.map((d) => JSON.parse(d) as DrawMessage).filter((m) => m.t === "reject");
    expect(rejects.length).toBeLessThanOrEqual(20);

    // Replacing Alice's channel in the same second does NOT reset her down allowance.
    const [, aliceToHost2] = r.connect(host, alice);
    r.flush();
    const bobBefore = r.get(host).ends.get(bob)!.sent.length;
    aliceToHost2.send(encodeDraw({ t: "down", s: host, v: "screen-1", g: 201, x: 0.5, y: 0.5 }));
    r.flush();
    expect(r.get(host).ends.get(bob)!.sent.length).toBe(bobBefore);

    // A second later, down works again; clear/undo remain unthrottled even after saturating lines.
    r.tick(1000);
    aliceToHost2.send(encodeDraw({ t: "down", s: host, v: "screen-1", g: 202, x: 0.2, y: 0.2 }));
    for (let i = 0; i < INK_RATE + 50; i++) aliceToHost2.send(encodeDraw({ t: "line", s: host, v: "screen-1", g: 202, x: 0.3, y: 0.3 }));
    aliceToHost2.send(encodeDraw({ t: "clear", s: host, v: "screen-1" }));
    r.flush();
    expect(r.strokes(host, host)).toEqual([]);
  });

  it("caps per-peer out.queue bytes and drops obsolete queued snapshot frames when own share changes", () => {
    const r = room([host, bob]);
    r.get(host).stream = "screen-1";
    r.signal();
    // Draw enough to have a snapshot queued behind a full buffer.
    for (let i = 0; i < 3; i++) {
      r.tick(100);
      draw(r.get(host).draw, host, Array.from({ length: 600 }, (_, j) => [j / 600, i / 3] as [number, number]));
    }
    const [toBob, toHost] = pair();
    toBob.bufferedAmount = SNAPSHOT_BUFFER;
    r.get(host).ends.set(bob, toBob);
    r.get(bob).ends.set(host, toHost);
    r.get(host).draw.channel(bob, toBob);
    r.get(bob).draw.channel(host, toHost);
    expect(toBob.sent.map((d) => JSON.parse(d).t)).toEqual(["hi"]);

    // Switching to screen-2 drops obsolete screen-1 snapshot frames instead of draining them first.
    r.get(host).stream = "screen-2";
    r.signal();
    toBob.bufferedAmount = 0;
    while (r.timers.length) r.timers.shift()!();
    r.flush();
    const sentMsgs = toBob.sent.map((d) => JSON.parse(d) as DrawMessage);
    expect(sentMsgs.some((m) => m.t === "ink" && m.v === "screen-1")).toBe(false);
    expect(sentMsgs.at(-1)).toEqual({ t: "begin", v: "screen-2" });

    // Stalling Bob and overflowing the 1 MiB queue cap fails the channel so it will reopen and resnapshot.
    toBob.bufferedAmount = SNAPSHOT_BUFFER;
    for (let s = 0; s < 120 && r.get(host).draw.has(bob); s++) {
      r.tick(1000);
      const pen = r.get(host).draw.penDown(host, 0.1, 0.1);
      if (!pen.ok) break;
      for (let p = 1; p < INK_RATE; p++) r.get(host).draw.penLine(pen.gesture, (p % 100) / 100, 0.5);
      r.get(host).draw.penUp(pen.gesture);
      if (s % 10 === 9) r.get(host).draw.clearMine(host);
    }
    expect(toBob.closed).toBe(true);
    expect(r.get(host).draw.has(bob)).toBe(false);
    expect(r.get(host).reopened).toContain(bob);
  });

  it("ties provisional ink to a successful transport send even while our own snapshot is queued", () => {
    const r = room([host, alice]);
    r.get(host).stream = "screen-1";
    r.get(alice).stream = "alice-screen";
    r.signal();
    const [hToA, aToH] = pair();
    // Alice's channel to host is backed up with Alice's own snapshot.
    aToH.bufferedAmount = SNAPSHOT_BUFFER;
    r.get(host).ends.set(alice, hToA);
    r.get(alice).ends.set(host, aToH);
    r.get(host).draw.channel(alice, hToA);
    r.get(alice).draw.channel(host, aToH);
    r.flush();
    // Alice draws on host's share: down must actually go onto the transport (not sit unseen behind Alice's snapshot).
    const pen = r.get(alice).draw.penDown(host, 0.1, 0.2);
    expect(pen.ok).toBe(true);
    expect(aToH.sent.map((d) => (JSON.parse(d) as DrawMessage).t)).toContain("down");
    // And if transport send throws, penDown fails and paints no provisional ink.
    aToH.failSend = true;
    const pen2 = r.get(alice).draw.penDown(host, 0.3, 0.4);
    expect(pen2).toEqual({ ok: false, why: "offline" });
    expect(r.strokes(alice, host)).toEqual([]);
  });
});

describe("Draw: snapshots", () => {
  it("brings a late joiner every stroke so far, the one being drawn included, without a ghost pointer", () => {
    const r = room([host, alice, bob]);
    r.connect(host, alice);
    r.get(host).stream = "screen-1";
    r.signal();
    r.flush();
    draw(r.get(alice).draw, host, [[0.1, 0.1], [0.2, 0.2]]);
    const open = r.get(alice).draw.penDown(host, 0.5, 0.5);
    if (!open.ok) throw new Error("pen");
    r.get(alice).draw.penLine(open.gesture, 0.6, 0.6);
    r.flush();
    // Bob's channel to the host opens now.
    r.connect(host, bob);
    r.connect(alice, bob);
    r.signal();
    r.flush();
    expect(r.strokes(bob, host)).toEqual([`${alice}:0.1,0.1,0.2,0.2`, `${alice}:0.5,0.5,0.6,0.6`]);
    expect(r.get(bob).draw.scene(host, r.now()).pointers).toEqual([]);
    // The stroke in progress carries on for him.
    r.get(alice).draw.penLine(open.gesture, 0.7, 0.7);
    r.get(alice).draw.penUp(open.gesture);
    r.flush();
    expect(r.strokes(bob, host)[1]).toBe(`${alice}:0.5,0.5,0.6,0.6,0.7,0.7`);
    expect(r.strokes(bob, host)).toEqual(r.strokes(host, host));
  });

  it("sends the snapshot once a connecting channel opens", () => {
    const r = room([host, bob]);
    r.get(host).stream = "screen-1";
    r.signal();
    draw(r.get(host).draw, host, [[0.4, 0.4]]);
    const [toBob] = r.connect(host, bob, "connecting");
    expect(toBob.sent).toEqual([]);
    toBob.readyState = toBob.peer.readyState = "open";
    toBob.onopen?.(new Event("open"));
    toBob.peer.onopen?.(new Event("open"));
    r.flush();
    expect(toBob.sent.map((d) => JSON.parse(d).t)).toEqual(["hi", "begin", "ink", "ink"]);
    expect(r.strokes(bob, host)).toEqual([`${host}:0.4,0.4`]);
  });

  it("paces a big snapshot behind a full buffer, keeping later ink after it", () => {
    const r = room([host, bob]);
    r.get(host).stream = "screen-1";
    r.signal();
    for (let i = 0; i < 3; i++) {
      r.tick(1000);
      const pen = r.get(host).draw.penDown(host, 0, i / 3);
      if (!pen.ok) throw new Error("pen");
      for (let j = 1; j < 600; j++) {
        r.tick(10);
        r.get(host).draw.penLine(pen.gesture, j / 600, i / 3);
      }
      r.get(host).draw.penUp(pen.gesture);
    }
    const [toBob] = r.connect(host, bob);
    r.signal();
    const firstBurst = toBob.sent.length;
    expect(firstBurst).toBeGreaterThan(3);
    // A full buffer holds the rest back, and new ink queues behind it.
    r.flush();
    toBob.sent.length = 0;
    const [toBob2] = (() => {
      const [a, b] = pair();
      a.bufferedAmount = SNAPSHOT_BUFFER;
      r.get(host).ends.set(bob, a);
      r.get(bob).ends.set(host, b);
      r.get(host).draw.channel(bob, a);
      r.get(bob).draw.channel(host, b);
      return [a, b];
    })();
    expect(toBob2.sent.map((d) => JSON.parse(d).t)).toEqual(["hi"]);
    draw(r.get(host).draw, host, [[0.9, 0.9]]);
    expect(toBob2.sent.map((d) => JSON.parse(d).t)).toEqual(["hi"]);
    toBob2.bufferedAmount = 0;
    r.timers.shift()!();
    r.flush();
    expect(r.strokes(bob, host)).toEqual(r.strokes(host, host));
    expect(r.strokes(bob, host).at(-1)).toBe(`${host}:0.9,0.9`);
  });

  it("starts a channel over when a snapshot frame can't be sent", () => {
    const r = room([host, bob]);
    r.get(host).stream = "screen-1";
    r.signal();
    draw(r.get(host).draw, host, [[0.4, 0.4]]);
    const [a, b] = pair();
    a.failSend = true;
    r.get(host).draw.channel(bob, a);
    r.get(bob).draw.channel(host, b);
    expect(a.closed).toBe(true);
    expect(r.get(host).reopened).toEqual([bob]);
    expect(r.get(host).draw.has(bob)).toBe(false);
  });

  it("replaces the channel and resnapshots when a live wipe fails to send, so boards converge", () => {
    const r = room([host, alice]);
    const [toAlice, toHost] = r.connect(host, alice);
    r.get(host).stream = "screen-1";
    r.signal();
    r.flush();
    draw(r.get(host).draw, host, [[0.1, 0.2]]);
    r.flush();
    expect(r.strokes(alice, host)).toEqual([`${host}:0.1,0.2`]);

    toAlice.failWhen = (m) => m.t === "ink" && m.m.t === "wipe";
    r.get(host).draw.wipe();
    // Failed wipe fails Alice's channel and requests reopen.
    expect(toAlice.closed).toBe(true);
    expect(r.get(host).reopened).toEqual([alice]);
    expect(r.get(host).draw.has(alice)).toBe(false);
    // Remote side sees the channel close, then the impolite side reopens a fresh pair.
    toHost.onclose?.(new Event("close"));
    expect(r.get(alice).draw.ready(host)).toBe(false);

    draw(r.get(host).draw, host, [[0.3, 0.4]]);
    r.connect(host, alice);
    r.flush();
    expect(r.strokes(host, host)).toEqual([`${host}:0.3,0.4`]);
    expect(r.strokes(alice, host)).toEqual([`${host}:0.3,0.4`]);
    expect(r.get(alice).draw.ready(host)).toBe(true);
  });

  it("recovers via channel replacement when an author's up fails to send, reconciling provisional ink", () => {
    const r = room([host, alice]);
    const [toAlice, toHost] = r.connect(host, alice);
    r.get(host).stream = "screen-1";
    r.signal();
    r.flush();
    const pen = r.get(alice).draw.penDown(host, 0.1, 0.2);
    if (!pen.ok) throw new Error("pen");
    r.flush();

    toHost.failWhen = (m) => m.t === "up";
    r.get(alice).draw.penUp(pen.gesture);
    // Author immediately drops the failed channel and surfaces offline/reconnecting, with no stuck provisional stroke.
    expect(toHost.closed).toBe(true);
    expect(r.get(alice).reopened).toEqual([host]);
    expect(r.get(alice).draw.ready(host)).toBe(false);
    expect(r.get(alice).draw.status(host).mine).toBe(false);
    // Owner learns the channel closed and ends Alice's open stroke.
    toAlice.onclose?.(new Event("close"));
    expect(r.get(host).draw.ownInk()!.strokes[0]!.open).toBe(false);
    // Reopening brings a fresh snapshot so both boards converge.
    r.connect(host, alice);
    r.flush();
    expect(r.strokes(alice, host)).toEqual(r.strokes(host, host));
    expect(r.get(alice).draw.ready(host)).toBe(true);
    expect(r.get(alice).draw.status(host).mine).toBe(true);
  });

  it("streams a maximum legal board snapshot to a slow viewer separately from live tail bytes without closing the channel", () => {
    const r = room([host, bob]);
    const hostDraw = r.get(host).draw;
    const streamId = "965626e3-48aa-4ca7-9a65-2b44d29ec760";
    r.get(host).stream = streamId;
    r.signal();

    // Populate 8,400 legal retained dots across 42 historical authors (~1.6 MB serialized snapshot).
    for (let a = 0; a < 42; a++) {
      const author = `history${String(a).padStart(4, "0")}` as MemberId;
      const [toAuthor] = pair();
      hostDraw.channel(author, toAuthor);
      for (let g = 1; g <= 200; g++) {
        r.tick(65);
        toAuthor.onmessage?.({ data: encodeDraw({ t: "down", s: host, v: streamId, g, x: 0.1537, y: 0.2746 }) } as MessageEvent);
        toAuthor.onmessage?.({ data: encodeDraw({ t: "up", s: host, v: streamId, g }) } as MessageEvent);
      }
      hostDraw.linkClosed(author);
    }
    expect(hostDraw.ownInk()!.strokes).toHaveLength(8400);

    // Slow viewer whose channel fills up at SNAPSHOT_BUFFER on every burst.
    const [toBob, toHost] = pair();
    const origSend = toBob.send.bind(toBob);
    toBob.send = (data: string) => {
      origSend(data);
      toBob.bufferedAmount += data.length;
    };
    r.get(host).ends.set(bob, toBob);
    r.get(bob).ends.set(host, toHost);
    hostDraw.channel(bob, toBob);
    r.get(bob).draw.channel(host, toHost);
    r.signal();
    expect(toBob.bufferedAmount).toBeGreaterThanOrEqual(SNAPSHOT_BUFFER);

    // Live drawing continues while the large snapshot is paused behind SNAPSHOT_BUFFER.
    for (let i = 0; i < 5; i++) {
      r.tick(100);
      const pen = hostDraw.penDown(host, 0.2 + i * 0.1, 0.4);
      if (!pen.ok) throw new Error("pen");
      hostDraw.penLine(pen.gesture, 0.25 + i * 0.1, 0.45);
      hostDraw.penUp(pen.gesture);
    }
    expect(toBob.closed).toBe(false);
    expect(hostDraw.has(bob)).toBe(true);

    // Drain the slow transport in chunks until the snapshot and live tail finish.
    let rounds = 0;
    while (r.timers.length > 0 && rounds++ < 50) {
      toBob.bufferedAmount = 0;
      const fn = r.timers.shift()!;
      fn();
      r.flush();
    }
    expect(toBob.closed).toBe(false);
    expect(r.get(host).reopened).toEqual([]);
    expect(r.get(bob).draw.scene(host, r.now()).strokes).toHaveLength(8405);
    expect(r.strokes(bob, host).slice(-5)).toEqual(r.strokes(host, host).slice(-5));

    // Also verify a full 50,000-point board (10 authors x 200 strokes x 25 points) with live ops.
    const r50 = room([host, bob]);
    const h50 = r50.get(host).draw;
    r50.get(host).stream = streamId;
    r50.signal();
    for (let a = 0; a < 10; a++) {
      const author = `fullart${String(a).padStart(4, "0")}` as MemberId;
      const [toAuthor] = pair();
      h50.channel(author, toAuthor);
      for (let s = 1; s <= 200; s++) {
        r50.tick(1000);
        toAuthor.onmessage?.({ data: encodeDraw({ t: "down", s: host, v: streamId, g: s, x: 0.1234, y: 0.5678 }) } as MessageEvent);
        for (let p = 1; p < 25; p++) {
          toAuthor.onmessage?.({ data: encodeDraw({ t: "line", s: host, v: streamId, g: s, x: 0.1234 + p * 0.01, y: 0.5678 }) } as MessageEvent);
        }
        toAuthor.onmessage?.({ data: encodeDraw({ t: "up", s: host, v: streamId, g: s }) } as MessageEvent);
      }
      h50.linkClosed(author);
    }
    expect(h50.ownInk()!.strokes.reduce((n, s) => n + s.points.length / 2, 0)).toBe(MAX_BOARD_POINTS);

    const [toBob50, toHost50] = pair();
    toBob50.bufferedAmount = SNAPSHOT_BUFFER;
    r50.get(host).ends.set(bob, toBob50);
    r50.get(bob).ends.set(host, toHost50);
    h50.channel(bob, toBob50);
    r50.get(bob).draw.channel(host, toHost50);
    r50.signal();
    // A live wipe queued behind the 50k snapshot must not trip OUT_QUEUE_LIMIT.
    h50.wipe();
    expect(toBob50.closed).toBe(false);
    expect(h50.has(bob)).toBe(true);
    toBob50.bufferedAmount = 0;
    while (r50.timers.length > 0) {
      r50.timers.shift()!();
      r50.flush();
    }
    expect(toBob50.closed).toBe(false);
    expect(r50.strokes(bob, host)).toEqual([]);
  });
});

describe("Draw: a share's ink lives as long as its stream", () => {
  const setup = () => {
    const r = room([host, bob]);
    r.connect(host, bob);
    r.get(host).stream = "screen-1";
    r.signal();
    r.flush();
    draw(r.get(host).draw, host, [[0.4, 0.4]]);
    r.flush();
    return r;
  };

  it("holds an early begin until signaling advertises its stream", () => {
    const r = room([host, bob]);
    r.connect(host, bob);
    r.get(host).stream = "screen-1";
    r.signalAt(host);
    draw(r.get(host).draw, host, [[0.4, 0.4]]);
    r.flush();
    expect(r.strokes(bob, host)).toEqual([]);
    expect(r.get(bob).draw.status(host).ready).toBe(false);
    r.signalAt(bob);
    expect(r.strokes(bob, host)).toEqual([`${host}:0.4,0.4`]);
    expect(r.get(bob).draw.status(host)).toEqual({ ready: true, mine: false, any: true });
  });

  it("keeps a newer stream's ink when signaling retires the old one late", () => {
    const r = setup();
    r.get(host).stream = "screen-2";
    r.signalAt(host);
    draw(r.get(host).draw, host, [[0.7, 0.7]]);
    r.flush();
    // Bob still sees screen-1 advertised: the new board waits.
    expect(r.strokes(bob, host)).toEqual([]);
    r.signalAt(bob);
    expect(r.strokes(bob, host)).toEqual([`${host}:0.7,0.7`]);
  });

  it("drops the board on the owner's end, on signaling's stop, and on the owner's link closing", () => {
    let r = setup();
    r.get(host).stream = null;
    r.signalAt(host);
    r.flush();
    r.get(host).stream = "screen-1";
    r.signalAt(bob); // Signaling hasn't caught up, but "end" already dropped it.
    expect(r.strokes(bob, host)).toEqual([]);

    r = setup();
    r.get(host).stream = null;
    r.signalAt(bob);
    r.get(host).stream = "screen-1";
    r.signalAt(bob);
    expect(r.strokes(bob, host)).toEqual([]);

    r = setup();
    r.get(bob).ends.get(host)!.onclose?.(new Event("close"));
    expect(r.strokes(bob, host)).toEqual([]);
    expect(r.get(bob).reopened).toEqual([host]);
    expect(r.get(bob).draw.status(host).ready).toBe(false);
  });

  it("forgets a departed member's board, but not their ink on someone else's share", () => {
    const r = room([host, alice, bob]);
    r.connect(host, alice);
    r.connect(host, bob);
    r.connect(alice, bob);
    r.get(host).stream = "screen-1";
    r.signal();
    r.flush();
    draw(r.get(alice).draw, host, [[0.2, 0.2]]);
    r.flush();
    // Alice leaves: her link to Bob closes, and signaling stops listing her.
    r.get(bob).draw.linkClosed(alice);
    r.get(host).draw.linkClosed(alice);
    expect(r.strokes(bob, host)).toEqual([`${alice}:0.2,0.2`]);
  });

  it("ends a departing author's stroke where it got to", () => {
    const r = room([host, alice, bob]);
    r.connect(host, alice);
    r.connect(host, bob);
    r.get(host).stream = "screen-1";
    r.signal();
    r.flush();
    const pen = r.get(alice).draw.penDown(host, 0.2, 0.2);
    if (!pen.ok) throw new Error("pen");
    r.get(alice).draw.penLine(pen.gesture, 0.3, 0.3);
    r.flush();
    r.get(host).ends.get(alice)!.onclose?.(new Event("close"));
    r.flush();
    const bobEnd = r.get(host).ends.get(bob)!;
    expect(bobEnd.sent.map((d) => JSON.parse(d)).at(-1)).toEqual({ t: "ink", v: "screen-1", a: alice, m: { t: "up", g: pen.gesture.g } });
    // Alice's next down starts a fresh stroke instead of extending the old one.
    expect(r.strokes(bob, host)).toEqual([`${alice}:0.2,0.2,0.3,0.3`]);
  });

  it("starts our own share over when our member id changes", () => {
    const r = setup();
    const me = r.get(host);
    expect(me.draw.ownInk()?.strokes).toHaveLength(1);
    const rejoined = "rejoined001" as MemberId;
    me.id = rejoined;
    r.signalAt(host);
    expect(me.draw.ownInk()).toEqual({ me: rejoined, v: "screen-1", strokes: [] });
    expect(me.draw.scene(host, 0).strokes).toEqual([]);
  });
});

describe("Draw: our stroke on a friend's share", () => {
  const setup = () => {
    const r = room([host, alice, bob]);
    r.connect(host, alice);
    r.connect(host, bob);
    r.connect(alice, bob);
    r.get(host).stream = "screen-1";
    r.signal();
    r.flush();
    return r;
  };

  it("shows it at once, once, and hands over to the owner's copy on its up", () => {
    const r = setup();
    const a = r.get(alice).draw;
    const pen = a.penDown(host, 0.1, 0.1);
    if (!pen.ok) throw new Error("pen");
    a.penLine(pen.gesture, 0.2, 0.2);
    expect(r.strokes(alice, host)).toEqual([`${alice}:0.1,0.1,0.2,0.2`]);
    expect(a.status(host).mine).toBe(true);
    // The owner's echo of the first point arrives: still painted once.
    r.flush();
    a.penLine(pen.gesture, 0.3, 0.3);
    expect(r.strokes(alice, host)).toEqual([`${alice}:0.1,0.1,0.2,0.2,0.3,0.3`]);
    a.penUp(pen.gesture);
    expect(r.strokes(alice, host)).toEqual([`${alice}:0.1,0.1,0.2,0.2,0.3,0.3`]);
    r.flush();
    expect(r.strokes(alice, host)).toEqual([`${alice}:0.1,0.1,0.2,0.2,0.3,0.3`]);
    // Points after "up" go nowhere.
    a.penLine(pen.gesture, 0.9, 0.9);
    r.flush();
    expect(r.strokes(host, host)).toEqual([`${alice}:0.1,0.1,0.2,0.2,0.3,0.3`]);
  });

  it("drops the stroke when the owner wipes it mid-gesture, and ignores the rest of it", () => {
    const r = setup();
    const a = r.get(alice).draw;
    const pen = a.penDown(host, 0.1, 0.1);
    if (!pen.ok) throw new Error("pen");
    r.flush();
    r.get(host).draw.wipe();
    r.flush();
    expect(r.strokes(alice, host)).toEqual([]);
    a.penLine(pen.gesture, 0.5, 0.5);
    a.penUp(pen.gesture);
    r.flush();
    expect(r.strokes(alice, host)).toEqual([]);
    expect(r.strokes(bob, host)).toEqual([]);
  });

  it("keeps the stroke when the owner's wipe came before it", () => {
    const r = setup();
    draw(r.get(bob).draw, host, [[0.6, 0.6]]);
    r.flush();
    const a = r.get(alice).draw;
    const pen = a.penDown(host, 0.1, 0.1);
    if (!pen.ok) throw new Error("pen");
    r.get(host).draw.wipe();
    r.flush();
    a.penUp(pen.gesture);
    r.flush();
    expect(r.strokes(alice, host)).toEqual([`${alice}:0.1,0.1`]);
    expect(r.strokes(bob, host)).toEqual([`${alice}:0.1,0.1`]);
  });

  it("drops it when our own undo takes it back mid-gesture", () => {
    const r = setup();
    const a = r.get(alice).draw;
    draw(a, host, [[0.7, 0.7]]);
    const pen = a.penDown(host, 0.1, 0.1);
    if (!pen.ok) throw new Error("pen");
    a.undo(host);
    r.flush();
    expect(r.strokes(alice, host)).toEqual([`${alice}:0.7,0.7`]);
    a.penLine(pen.gesture, 0.2, 0.2);
    r.flush();
    expect(r.strokes(host, host)).toEqual([`${alice}:0.7,0.7`]);
  });

  it("starts nothing while the owner can't be reached", () => {
    const r = room([host, alice]);
    r.get(host).stream = "screen-1";
    r.signal();
    expect(r.get(alice).draw.penDown(host, 0.1, 0.1)).toEqual({ ok: false, why: "offline" });
    expect(r.get(alice).draw.status(host).ready).toBe(false);
    expect(r.strokes(alice, host)).toEqual([]);
    r.connect(host, alice);
    r.flush();
    expect(r.get(alice).draw.status(host).ready).toBe(true);
  });

  it("forgets it when the owner's link closes", () => {
    const r = setup();
    const a = r.get(alice).draw;
    expect(a.penDown(host, 0.1, 0.1).ok).toBe(true);
    r.get(alice).ends.get(host)!.onclose?.(new Event("close"));
    expect(r.strokes(alice, host)).toEqual([]);
    expect(a.status(host)).toEqual({ ready: false, mine: false, any: false });
  });

  it("caps a viewer's provisional stroke to MAX_STROKE_POINTS and remaining author/board budget and stops sending past it", () => {
    const r = setup();
    const a = r.get(alice).draw;
    const toHost = r.get(alice).ends.get(host)!;

    // 1. Single stroke capped at MAX_STROKE_POINTS (4000).
    const pen = a.penDown(host, 0, 0);
    if (!pen.ok) throw new Error("pen");
    const sentBefore = toHost.sent.length;
    for (let i = 1; i <= MAX_STROKE_POINTS + 100; i++) {
      r.tick(10);
      a.penLine(pen.gesture, (i % 100) / 100, 0.5);
      r.flush();
    }
    expect(a.scene(host, r.now()).strokes[0]!.points.length / 2).toBe(MAX_STROKE_POINTS);
    expect(toHost.sent.length - sentBefore).toBe(MAX_STROKE_POINTS - 1);
    a.penUp(pen.gesture);
    r.flush();
    expect(a.scene(host, r.now()).strokes[0]!.points.length / 2).toBe(MAX_STROKE_POINTS);

    // 2. Remaining author budget (10,000 total -> 6,000 left; after another 4,000 -> 2,000 left).
    r.tick(1000);
    const pen2 = a.penDown(host, 0, 0.2);
    if (!pen2.ok) throw new Error("pen2");
    for (let i = 1; i < MAX_STROKE_POINTS; i++) {
      r.tick(10);
      a.penLine(pen2.gesture, (i % 100) / 100, 0.2);
      r.flush();
    }
    a.penUp(pen2.gesture);
    r.flush();

    r.tick(1000);
    const pen3 = a.penDown(host, 0, 0.4);
    if (!pen3.ok) throw new Error("pen3");
    const sent3 = toHost.sent.length;
    for (let i = 1; i <= 2500; i++) {
      r.tick(10);
      a.penLine(pen3.gesture, (i % 100) / 100, 0.4);
      r.flush();
    }
    const remAuthor = MAX_AUTHOR_POINTS - MAX_STROKE_POINTS * 2; // 2000
    expect(a.scene(host, r.now()).strokes[2]!.points.length / 2).toBe(remAuthor);
    expect(toHost.sent.length - sent3).toBe(remAuthor - 1);
    a.penUp(pen3.gesture);
    r.flush();
    expect(a.scene(host, r.now()).strokes[2]!.points.length / 2).toBe(remAuthor);
  });

  it("caps a viewer's provisional stroke to remaining board budget across authors", () => {
    const authors = Array.from({ length: 5 }, (_, i) => `artist${String(i).padStart(5, "0")}` as MemberId);
    const r = room([host, alice, ...authors]);
    r.connect(host, alice);
    for (const a of authors) r.connect(host, a);
    r.get(host).stream = "screen-1";
    r.signal();
    r.flush();
    // Fill 49,950 points across 5 other authors (9,990 each), leaving 50 points of board room.
    for (const a of authors) {
      for (let s = 0; s < 3; s++) {
        r.tick(1000);
        const count = s < 2 ? 3500 : 2990;
        const pen = r.get(a).draw.penDown(host, 0, 0);
        if (!pen.ok) throw new Error("pen");
        for (let i = 1; i < count; i++) {
          r.tick(10);
          r.get(a).draw.penLine(pen.gesture, (i % 100) / 100, 0.5);
          if (i % 100 === 0) r.flush();
        }
        r.get(a).draw.penUp(pen.gesture);
        r.flush();
      }
    }
    const aliceDraw = r.get(alice).draw;
    const toHost = r.get(alice).ends.get(host)!;
    const pen = aliceDraw.penDown(host, 0.1, 0.1);
    if (!pen.ok) throw new Error("pen");
    const sentBefore = toHost.sent.length;
    for (let i = 1; i <= 100; i++) {
      r.tick(10);
      aliceDraw.penLine(pen.gesture, (i % 100) / 100, 0.2);
      r.flush();
    }
    expect(aliceDraw.scene(host, r.now()).strokes.at(-1)!.points.length / 2).toBe(50);
    expect(toHost.sent.length - sentBefore).toBe(49);
    aliceDraw.penUp(pen.gesture);
    r.flush();
    expect(aliceDraw.scene(host, r.now()).strokes.at(-1)!.points.length / 2).toBe(50);
  });

  it("keeps several in-flight provisional gestures per share so a fast second stroke does not blink out the first", () => {
    const r = setup();
    const a = r.get(alice).draw;
    // Draw two strokes before any echo returns from the owner.
    const p1 = a.penDown(host, 0.1, 0.1);
    if (!p1.ok) throw new Error("p1");
    a.penLine(p1.gesture, 0.2, 0.2);
    a.penUp(p1.gesture);
    const p2 = a.penDown(host, 0.5, 0.5);
    if (!p2.ok) throw new Error("p2");
    a.penLine(p2.gesture, 0.6, 0.6);
    // Both strokes are visible on Alice's screen before the owner echoes either one.
    expect(r.strokes(alice, host)).toEqual([`${alice}:0.1,0.1,0.2,0.2`, `${alice}:0.5,0.5,0.6,0.6`]);
    // Flush stroke 1's echo + up and stroke 2's down + line (stroke 2 still open): both painted once.
    r.flush();
    expect(r.strokes(alice, host)).toEqual([`${alice}:0.1,0.1,0.2,0.2`, `${alice}:0.5,0.5,0.6,0.6`]);
    a.penUp(p2.gesture);
    r.flush();
    expect(r.strokes(alice, host)).toEqual(r.strokes(host, host));
  });

  it("publishes an accepted down or line in board order before handling author channel send failure", () => {
    const r = room([host, alice, bob]);
    const [hostToAlice] = r.connect(host, alice);
    const [hostToBob] = r.connect(host, bob);
    r.get(host).stream = "screen-1";
    r.signal();
    r.flush();

    // Inject send failure on Alice's channel when Host echoes Alice's down back to Alice.
    r.get(host).events.length = 0;
    hostToBob.sent.length = 0;
    hostToAlice.failWhen = (m) => m.t === "ink" && m.m.t === "down";
    const pen = r.get(alice).draw.penDown(host, 0.4, 0.6);
    if (!pen.ok) throw new Error("pen");
    r.flush();

    expect(r.get(host).draw.ownInk()!.strokes[0]!.open).toBe(false);
    expect(hostToBob.sent.map((d) => JSON.parse(d)).filter((m) => m.t === "ink").map((m) => m.m.t)).toEqual(["down", "up"]);
    expect(r.get(host).events.map((e) => (e.k === "ink" ? `ink:${e.m.t}` : e.k))).toEqual(["ink:down", "ink:up", "forget"]);
    expect(r.get(host).draw.scene(host, r.now()).pointers).toEqual([]);

    // Same ordering check when a line echo fails on the author's channel.
    const [hostToAlice2] = r.connect(host, alice);
    r.flush();
    const pen2 = r.get(alice).draw.penDown(host, 0.1, 0.1);
    if (!pen2.ok) throw new Error("pen2");
    r.flush();
    r.get(host).events.length = 0;
    hostToBob.sent.length = 0;
    hostToAlice2.failWhen = (m) => m.t === "ink" && m.m.t === "line";
    r.get(alice).draw.penLine(pen2.gesture, 0.5, 0.5);
    r.flush();

    expect(hostToBob.sent.map((d) => JSON.parse(d)).filter((m) => m.t === "ink").map((m) => m.m.t)).toEqual(["line", "up"]);
    expect(r.get(host).events.map((e) => (e.k === "ink" ? `ink:${e.m.t}` : e.k))).toEqual(["ink:line", "ink:up", "forget"]);
    expect(r.get(host).draw.scene(host, r.now()).pointers).toEqual([]);
  });

  it("clears own share before broadcasting end so a failing peer does not emit ink(up) after end", () => {
    const r = room([host, alice, bob]);
    const [hostToAlice] = r.connect(host, alice);
    const [hostToBob] = r.connect(host, bob);
    r.get(host).stream = "screen-1";
    r.signal();
    r.flush();

    const pen = r.get(alice).draw.penDown(host, 0.2, 0.2);
    if (!pen.ok) throw new Error("pen");
    r.flush();

    r.get(host).events.length = 0;
    hostToBob.sent.length = 0;
    hostToAlice.failWhen = (m) => m.t === "end";
    r.get(host).stream = null;
    r.signal();

    expect(hostToBob.sent.map((d) => JSON.parse(d).t)).toEqual(["end"]);
    expect(r.get(host).events.filter((e) => e.k === "ink")).toEqual([]);
  });
});

describe("Draw: pointers and pings", () => {
  const setup = () => {
    let now = 0;
    const draw = new Draw({ selfId: () => alice, now: () => now });
    const [toHost, hostSide] = pair();
    const [toBob, bobSide] = pair();
    draw.channel(host, toHost);
    draw.channel(bob, toBob);
    let changes = 0;
    draw.subscribe(() => changes++);
    const receive = (end: End, msg: DrawMessage | string) => end.onmessage?.({ data: typeof msg === "string" ? msg : encodeDraw(msg) } as MessageEvent);
    return { draw, toHost, toBob, hostSide, bobSide, receive, changes: () => changes, tick: (ms: number) => (now += ms) };
  };

  it("credits pointers to the channel's member, whatever the message says, and idles them out", () => {
    const { draw, toBob, receive, changes } = setup();
    receive(toBob, { t: "move", s: host, x: 0.1, y: 0.2 });
    receive(toBob, "garbage");
    expect(changes()).toBe(1);
    expect(draw.scene(host, 0).pointers).toEqual([{ author: bob, x: 0.1, y: 0.2 }]);
    expect(draw.scene(host, POINTER_IDLE_MS - 1).live).toBe(true);
    expect(draw.scene(host, POINTER_IDLE_MS).pointers).toEqual([]);
  });

  it("pings a spot, ages the ping, drops it, and keeps a few per author", () => {
    const { draw, toBob, receive, tick } = setup();
    receive(toBob, { t: "ping", s: host, x: 0.3, y: 0.7 });
    expect(draw.scene(host, 0).pings).toEqual([{ author: bob, x: 0.3, y: 0.7, age: 0 }]);
    expect(draw.scene(host, PING_MS).pings).toEqual([]);
    for (let i = 0; i < MAX_PINGS + 2; i++) {
      tick(PING_RECEIVE_GAP_MS);
      receive(toBob, { t: "ping", s: host, x: i / 10, y: 0 });
    }
    expect(draw.scene(host, PING_MS).pings.map((p) => p.x)).toEqual([0.2, 0.3, 0.4]);
  });

  it("forgets a member's pointer and pings when their link closes", () => {
    const { draw, toBob, receive } = setup();
    receive(toBob, { t: "move", s: host, x: 0.1, y: 0.2 });
    toBob.onclose?.(new Event("close"));
    expect(draw.scene(host, 0).pointers).toEqual([]);
    receive(toBob, { t: "move", s: host, x: 0.1, y: 0.2 });
    expect(draw.scene(host, 0).pointers).toEqual([]);
  });

  it("drops pointer moves on a backed-up channel, and skips channels that aren't open", () => {
    const { draw, toHost, toBob } = setup();
    toHost.sent.length = 0;
    toBob.sent.length = 0;
    toHost.bufferedAmount = 1 << 20;
    toBob.readyState = "connecting";
    draw.send({ t: "move", s: host, x: 0.1, y: 0.1 });
    draw.send({ t: "leave", s: host });
    expect(toHost.sent.map((d) => JSON.parse(d).t)).toEqual(["leave"]);
    expect(toBob.sent).toEqual([]);
  });

  it("takes in one ping per friend per PING_RECEIVE_GAP_MS, however fast they come", () => {
    const { draw, toHost, toBob, receive, tick } = setup();
    const heard: string[] = [];
    draw.onEvent((e) => { if (e.k === "mark") heard.push(e.author); });
    receive(toBob, { t: "ping", s: host, x: 0.1, y: 0.1 });
    for (let i = 0; i < 50; i++) receive(toBob, { t: "ping", s: host, x: 0.2, y: 0.2 });
    receive(toHost, { t: "ping", s: host, x: 0.3, y: 0.3 });
    tick(PING_RECEIVE_GAP_MS);
    receive(toBob, { t: "ping", s: host, x: 0.4, y: 0.4 });
    expect(heard).toEqual([bob, host, bob]);
  });

  it("sends at most one of our own pings per PING_EVERY_MS, across every screen", () => {
    const { draw, toBob, tick } = setup();
    toBob.sent.length = 0;
    draw.send({ t: "ping", s: host, x: 0.1, y: 0.1 });
    draw.send({ t: "ping", s: bob, x: 0.2, y: 0.2 });
    tick(PING_EVERY_MS - 1);
    draw.send({ t: "ping", s: bob, x: 0.3, y: 0.3 });
    tick(1);
    draw.send({ t: "ping", s: bob, x: 0.4, y: 0.4 });
    expect(toBob.sent.map((d) => JSON.parse(d).x)).toEqual([0.1, 0.4]);
  });

  it("keeps telling the other listeners when one of them throws", () => {
    const { draw, toBob, receive, changes } = setup();
    const heard: string[] = [];
    const error = console.error;
    console.error = () => {};
    try {
      draw.onEvent(() => { throw new Error("broken listener"); });
      draw.onEvent((e) => heard.push(e.k));
      receive(toBob, { t: "move", s: host, x: 0.5, y: 0.5 });
    } finally {
      console.error = error;
    }
    expect(heard).toEqual(["mark"]);
    expect(changes()).toBe(1);
  });

  it("lets a newer channel from the same member replace the older one", () => {
    const { draw, toBob, receive } = setup();
    const [extra] = pair();
    draw.channel(bob, extra);
    expect(toBob.closed).toBe(true);
    receive(toBob, { t: "move", s: host, x: 0.5, y: 0.5 });
    expect(draw.scene(host, 0).pointers).toEqual([]);
  });

  it("sends nothing before joining, and closes every channel on close", () => {
    const draw = new Draw({ selfId: () => null, now: () => 0 });
    const [dc] = pair();
    draw.channel(host, dc);
    draw.send({ t: "move", s: host, x: 0, y: 0 });
    expect(draw.penDown(host, 0, 0)).toEqual({ ok: false, why: "offline" });
    expect(dc.sent).toEqual([]);
    const { draw: d, toHost, toBob } = setup();
    d.close();
    expect(toHost.closed && toBob.closed).toBe(true);
  });

  it("ignores pointer/ping marks for unknown share ids so fake shares cannot exhaust MAX_SHARES", () => {
    const { draw, toHost, toBob, receive } = setup();
    for (let i = 0; i < 20; i++) {
      receive(toBob, { t: "move", s: `fakeshare${String(i).padStart(2, "0")}` as MemberId, x: 0.5, y: 0.5 });
    }
    draw.sync(alice, "screen-1", new Map([[host, null], [bob, null]]));
    receive(toHost, { t: "move", s: alice, x: 0.2, y: 0.3 });
    receive(toHost, { t: "ping", s: alice, x: 0.4, y: 0.5 });
    expect(draw.scene(alice, 0).pointers).toEqual([{ author: host, x: 0.2, y: 0.3 }]);
    expect(draw.scene(alice, 0).pings).toEqual([{ author: host, x: 0.4, y: 0.5, age: 0 }]);
  });

  it("bounds attributed ephemeral pointers independently of ink and skips pending unadvertised shares", () => {
    const { draw, toHost, receive, tick } = setup();
    // Pending share (not advertised yet): attributed ink creates no pointer entries.
    receive(toHost, { t: "begin", v: "s1" });
    for (let i = 0; i < 64; i++) {
      const a = `history${String(i).padStart(3, "0")}` as MemberId;
      receive(toHost, { t: "ink", v: "s1", a, m: { t: "down", g: 1, x: 0.1, y: 0.2 } });
      receive(toHost, { t: "ink", v: "s1", a: host, m: { t: "wipe" } });
    }
    expect(draw.scene(host, 1).pointers).toEqual([]);

    // Active share: attributed pointers are strictly bounded even without calling scene().
    draw.sync(alice, null, new Map([[host, "s1"]]));
    for (let i = 0; i < 64; i++) {
      const a = `artist${String(i).padStart(4, "0")}` as MemberId;
      receive(toHost, { t: "ink", v: "s1", a, m: { t: "down", g: 1, x: 0.1, y: 0.2 } });
      receive(toHost, { t: "ink", v: "s1", a: host, m: { t: "wipe" } });
    }
    expect(draw.scene(host, 1).pointers.length).toBeLessThanOrEqual(16);
    tick(POINTER_IDLE_MS + 1);
    expect(draw.scene(host, POINTER_IDLE_MS + 1).pointers).toEqual([]);
  });

  it("detects an old-version peer from legacy stroke frames and clears once they leave or speak v2", () => {
    const r = room([host, alice]);
    r.connect(host, alice);
    // Bob is an old main tab: opens a channel without sending v2 `hi`.
    const [hToB, bToH] = pair();
    r.get(host).ends.set(bob, hToB);
    r.get(host).draw.channel(bob, hToB);
    r.get(host).stream = "screen-1";
    r.signal();
    r.flush();
    expect(r.get(host).draw.incompatible(host)).toEqual([]);
    // Bob (old main tab) sends a pre-v2 stroke (no v/g) on host's share.
    bToH.send(JSON.stringify({ t: "down", s: host, x: 0.2, y: 0.3 }));
    r.flush();
    expect(r.get(host).draw.incompatible(host)).toEqual([bob]);
    // Once Bob leaves (or reloads and reconnects on v2), the incompatibility clears.
    r.get(host).draw.linkClosed(bob);
    expect(r.get(host).draw.incompatible(host)).toEqual([]);
  });

  it("detects an old-version share owner when an open channel sends no begin, and clears if begin arrives", () => {
    const r = room([host, alice]);
    // Host is an old tab: connects draw channel and advertises a stream, but never sends begin.
    const [hToA, aToH] = pair();
    r.get(alice).ends.set(host, aToH);
    r.get(alice).draw.channel(host, aToH);
    r.get(host).stream = "screen-1";
    r.signalAt(alice);
    expect(r.get(alice).draw.incompatible(host)).toEqual([]);
    // After the compat wait timer fires with no begin, Alice flags host as incompatible.
    expect(r.timers.length).toBeGreaterThan(0);
    r.timers.shift()!();
    expect(r.get(alice).draw.incompatible(host)).toEqual([host]);
    // If host actually speaks v2 (late begin), the flag clears immediately.
    hToA.send(encodeDraw({ t: "begin", v: "screen-1" }));
    r.flush();
    expect(r.get(alice).draw.incompatible(host)).toEqual([]);
  });

  it("advertises v2 capability on open: catches passive old viewers, avoids mislabeling delayed current sharers, and ignores crafted legacy frames from v2 peers", () => {
    // 1. Passive old viewer (never sends hi or draws, may send pings) is caught after COMPAT_WAIT_MS.
    const r1 = room([host, bob]);
    const [hToB, bToH] = pair();
    r1.get(host).ends.set(bob, hToB);
    r1.get(host).stream = "screen-1";
    r1.signalAt(host);
    r1.get(host).draw.channel(bob, hToB);
    expect(hToB.sent.map((d) => JSON.parse(d))).toContainEqual({ t: "hi", v: 2 });
    // Passive old viewer pings but never sends hi or legacy stroke frames.
    bToH.send(encodeDraw({ t: "ping", s: host, x: 0.4, y: 0.4 }));
    r1.flush();
    expect(r1.get(host).draw.incompatible(host)).toEqual([]);
    expect(r1.timers.length).toBeGreaterThan(0);
    while (r1.timers.length > 0) r1.timers.shift()!();
    expect(r1.get(host).draw.incompatible(host)).toEqual([bob]);

    // 2. Current v2 sharer sends hi on open, so a delayed begin past COMPAT_WAIT_MS never flags them legacy.
    const r2 = room([host, alice]);
    const [hToA, aToH] = pair();
    r2.get(alice).ends.set(host, aToH);
    r2.get(alice).draw.channel(host, aToH);
    r2.get(host).stream = "screen-1";
    r2.signalAt(alice);
    hToA.send(JSON.stringify({ t: "hi", v: 2 }));
    r2.flush();
    while (r2.timers.length > 0) r2.timers.shift()!();
    expect(r2.get(alice).draw.incompatible(host)).toEqual([]);
    expect(r2.get(alice).draw.ready(host)).toBe(false);
    hToA.send(encodeDraw({ t: "begin", v: "screen-1" }));
    r2.flush();
    expect(r2.get(alice).draw.ready(host)).toBe(true);
    expect(r2.get(alice).draw.incompatible(host)).toEqual([]);

    // 3. A verified v2 peer cannot be flagged legacy by a crafted legacy frame.
    const r3 = room([host, bob]);
    r3.connect(host, bob);
    r3.get(host).stream = "screen-1";
    r3.signal();
    r3.flush();
    expect(r3.get(host).draw.incompatible(host)).toEqual([]);
    r3.get(bob).ends.get(host)!.send(JSON.stringify({ t: "clear", s: host }));
    r3.get(bob).ends.get(host)!.send(JSON.stringify({ t: "down", s: host, x: 0.2, y: 0.3 }));
    r3.flush();
    expect(r3.get(host).draw.incompatible(host)).toEqual([]);
  });

  it("ignores leave when the author has no pointer without allocating or notifying listeners", () => {
    const { draw, toBob, receive, changes } = setup();
    const heard: DrawEvent[] = [];
    draw.onEvent((e) => heard.push(e));
    receive(toBob, { t: "leave", s: host });
    expect(heard).toEqual([]);
    expect(changes()).toBe(0);
    expect((draw as unknown as { marks: Map<unknown, unknown> }).marks.size).toBe(0);
    // Once a pointer exists, leave clears it once and subsequent leaves are ignored.
    receive(toBob, { t: "move", s: host, x: 0.2, y: 0.3 });
    receive(toBob, { t: "leave", s: host });
    receive(toBob, { t: "leave", s: host });
    expect(heard.map((e) => (e.k === "mark" ? e.msg.t : e.k))).toEqual(["move", "leave"]);
    expect(changes()).toBe(2);
    expect((draw as unknown as { marks: Map<unknown, unknown> }).marks.size).toBe(0);
  });
});

describe("PenPacer", () => {
  it("paces line sends at 8 ms, skips tiny steps, and flushes the last held point on end", () => {
    let now = 0;
    const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
    const lines: [number, number][] = [];
    const ups: number[] = [];
    const pacer = new PenPacer({
      now: () => now,
      setTimeout: (fn, ms) => {
        const entry = { fn, ms, cleared: false };
        timers.push(entry);
        return entry;
      },
      clearTimeout: (id) => {
        (id as { cleared: boolean }).cleared = true;
      },
      onLine: (_g, x, y) => lines.push([x, y]),
      onUp: (g) => ups.push(g.g),
    });
    const gesture = { share: host, v: "s1", g: 1 };
    pacer.start(gesture, 0.1, 0.1);
    // Moves inside the 8 ms window are coalesced into a single scheduled send.
    now = 2;
    pacer.move(0.2, 0.2);
    now = 5;
    pacer.move(0.3, 0.3);
    expect(lines).toEqual([]);
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(LINE_EVERY_MS - 2);
    // Timer fires at 8 ms with the latest held point.
    now = 8;
    timers[0]!.fn();
    expect(lines).toEqual([[0.3, 0.3]]);
    // Tiny step (< MIN_STEP) is ignored even after the window.
    now = 20;
    pacer.move(0.3001, 0.3001);
    expect(lines).toEqual([[0.3, 0.3]]);
    // A real move held inside the window flushes right before penUp when ended early.
    pacer.move(0.5, 0.5);
    expect(lines).toEqual([[0.3, 0.3], [0.5, 0.5]]);
    now = 23;
    pacer.move(0.8, 0.8);
    expect(lines).toEqual([[0.3, 0.3], [0.5, 0.5]]);
    now = 24;
    pacer.end();
    expect(lines).toEqual([[0.3, 0.3], [0.5, 0.5], [0.8, 0.8]]);
    expect(ups).toEqual([1]);
    expect(pacer.active).toBe(false);
  });
});

describe("isUndoKey", () => {
  const key = (over: Partial<KeyboardEvent>) => ({ key: "z", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, isComposing: false, ...over }) as KeyboardEvent;
  it("is Ctrl+Z or Cmd+Z, outside text fields, without Shift or Alt", () => {
    expect(isUndoKey(key({ ctrlKey: true }), false)).toBe(true);
    expect(isUndoKey(key({ metaKey: true, key: "Z" }), false)).toBe(true);
    expect(isUndoKey(key({ ctrlKey: true }), true)).toBe(false);
    expect(isUndoKey(key({ ctrlKey: true, shiftKey: true }), false)).toBe(false);
    expect(isUndoKey(key({ ctrlKey: true, altKey: true }), false)).toBe(false);
    expect(isUndoKey(key({ ctrlKey: true, isComposing: true }), false)).toBe(false);
    expect(isUndoKey(key({}), false)).toBe(false);
  });
});

describe("contentRect", () => {
  it("letterboxes a wide picture in a tall box", () => {
    expect(contentRect(1000, 1000, 1920, 1080)).toEqual({ x: 0, y: 218.75, w: 1000, h: 562.5 });
  });

  it("pillarboxes a tall picture in a wide box", () => {
    expect(contentRect(2000, 1000, 1000, 1000)).toEqual({ x: 500, y: 0, w: 1000, h: 1000 });
  });

  it("falls back to the whole box before the video has a size", () => {
    expect(contentRect(800, 600, 0, 0)).toEqual({ x: 0, y: 0, w: 800, h: 600 });
  });
});

describe("colorFor", () => {
  it("is stable for a member", () => {
    expect(colorFor(alice)).toBe(colorFor(alice));
    expect(colorFor(alice)).toMatch(/^#[0-9a-f]{6}$/);
  });
});
