// Draw: live pointers, pings and ink over a shared screen, on a "draw" data channel to every peer.
//
// Pointers and pings go from each member straight to everyone and fade. Ink stays until its author
// undoes or clears it, so everyone must agree on it: the share's owner is the one place it changes.
// Authors submit ink to the owner, the owner admits it into its board (ink.ts) and broadcasts what
// it took, and every viewer's copy of that share's ink is the owner's log replayed in the owner's order.
// Coordinates are fractions (0–1) of the shared picture, so screens and windows of any size line up.

import { isMemberId, type MemberId } from "../../shared/protocol.ts";
import { InkBoard, type InkOp, type InkStroke, isGesture, parseInkOp, round4, snapshotOps, wireOp } from "./ink.ts";

export const DRAW_LABEL = "draw";

/** Peer to peer, faded by every viewer. `s` is the member whose share the mark is on. */
export type PointerMessage =
  | { t: "move"; s: MemberId; x: number; y: number }
  | { t: "leave"; s: MemberId }
  /** "Look here": a pulse at one spot, from a click on the picture while the pen isn't picked up. */
  | { t: "ping"; s: MemberId; x: number; y: number };

/** Ink an author asks owner `s` to take, for the share stream `v` as the author knows it. */
export type SubmitMessage =
  | { t: "down"; s: MemberId; v: string; g: number; x: number; y: number }
  | { t: "line"; s: MemberId; v: string; g: number; x: number; y: number }
  | { t: "up"; s: MemberId; v: string; g: number }
  | { t: "undo"; s: MemberId; v: string }
  | { t: "clear"; s: MemberId; v: string };

/** From a share's owner about its own share: the channel's peer is the share. */
export type OwnerMessage =
  | { t: "begin"; v: string }
  | { t: "ink"; v: string; a: MemberId; m: InkOp }
  | { t: "reject"; v: string; g: number }
  | { t: "end"; v: string };

export type DrawMessage = PointerMessage | SubmitMessage | OwnerMessage;

/** A pointer that hasn't moved for this long disappears. */
export const POINTER_IDLE_MS = 5000;
/** A ping pulses this long, fading over its last PING_FADE_MS. */
export const PING_MS = 3000;
export const PING_FADE_MS = 600;
/** Live pings per author on one share; a new one past this pushes out the oldest. */
export const MAX_PINGS = 3;
/** We send at most one ping this often, on any screen: a double-click is one ping. */
export const PING_EVERY_MS = 500;
/**
 * We take in at most one ping per friend this often. Half the sending gap, so two honest pings that
 * network jitter brings closer together both arrive, while a flood is still cut down.
 */
export const PING_RECEIVE_GAP_MS = PING_EVERY_MS / 2;
/** The owner takes at most this many ink submissions per author per second; extra points are dropped. */
export const INK_RATE = 200;
/** Snapshot frames carry points; every other message is small. */
export const MAX_INK_FRAME = 4096;
export const MAX_FRAME = 1024;
/** A snapshot waits while this much is still unsent on the channel. */
export const SNAPSHOT_BUFFER = 256 * 1024;
const SNAPSHOT_RETRY_MS = 50;
/** Rooms hold at most 10 members; pointers for more shares than this are junk from a misbehaving peer. */
const MAX_SHARES = 16;
const MAX_STREAM_ID = 128;
/** Pointer moves are dropped rather than queued behind this much unsent data. */
const MOVE_BUFFER_LIMIT = 64 * 1024;

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const isStream = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_STREAM_ID;
const coord = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? clamp01(v) : null);

export function parseDraw(data: unknown): DrawMessage | null {
  if (typeof data !== "string" || data.length > MAX_INK_FRAME) return null;
  let v: unknown;
  try {
    v = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const m = v as Record<string, unknown>;
  // Only a snapshot's points may use the bigger frame.
  const points = m.t === "ink" && typeof m.m === "object" && m.m !== null && (m.m as { t?: unknown }).t === "pts";
  if (!points && data.length > MAX_FRAME) return null;
  switch (m.t) {
    case "begin":
    case "end":
      return isStream(m.v) ? { t: m.t, v: m.v } : null;
    case "reject":
      return isStream(m.v) && isGesture(m.g) ? { t: "reject", v: m.v, g: m.g } : null;
    case "ink": {
      if (!isStream(m.v) || !isMemberId(m.a)) return null;
      const op = parseInkOp(m.m, true);
      return op ? { t: "ink", v: m.v, a: m.a, m: op } : null;
    }
  }
  if (!isMemberId(m.s)) return null;
  const s = m.s;
  switch (m.t) {
    case "move":
    case "ping": {
      const x = coord(m.x);
      const y = coord(m.y);
      return x === null || y === null ? null : { t: m.t, s, x, y };
    }
    case "leave":
      return { t: "leave", s };
    case "undo":
    case "clear":
      return isStream(m.v) ? { t: m.t, s, v: m.v } : null;
    case "up":
      return isStream(m.v) && isGesture(m.g) ? { t: "up", s, v: m.v, g: m.g } : null;
    case "down":
    case "line": {
      const x = coord(m.x);
      const y = coord(m.y);
      if (!isStream(m.v) || !isGesture(m.g) || x === null || y === null) return null;
      return { t: m.t, s, v: m.v, g: m.g, x, y };
    }
    default:
      return null;
  }
}

export function encodeDraw(msg: DrawMessage): string {
  if (msg.t === "ink") return JSON.stringify({ ...msg, m: wireOp(msg.m) });
  return JSON.stringify("x" in msg ? { ...msg, x: round4(msg.x), y: round4(msg.y) } : msg);
}

/** What to paint on one share. Strokes come in board order, with our own stroke in progress last. */
export interface Scene {
  strokes: { author: MemberId; points: readonly number[] }[];
  pointers: { author: MemberId; x: number; y: number }[];
  /** `age` is how long ago the ping arrived, in ms. */
  pings: { author: MemberId; x: number; y: number; age: number }[];
  /** Something will change with time alone (a pointer to idle out, a ping to fade). */
  live: boolean;
}

/** What the controls for one share need to know. */
export interface InkStatus {
  /** Our ink can reach the share's owner. */
  ready: boolean;
  /** We have ink on it. */
  mine: boolean;
  /** Anyone has ink on it. */
  any: boolean;
}

export interface Gesture {
  readonly share: MemberId;
  readonly v: string;
  readonly g: number;
}

export type PenResult = { ok: true; gesture: Gesture } | { ok: false; why: "offline" | "full" };

/** Everything that changes what's drawn, for the desktop glass (glass.ts) and the room's cues. */
export type DrawEvent =
  | { k: "mark"; author: MemberId; msg: PointerMessage }
  /** An op the share's ink took, in its order. */
  | { k: "ink"; share: MemberId; a: MemberId; m: InkOp }
  /** `member`'s pointer and pings are gone everywhere. */
  | { k: "forget"; member: MemberId }
  /** The share's owner refused our ink: the board is full for us. */
  | { k: "rejected"; share: MemberId }
  | { k: "clear" };

export type Channel = Pick<RTCDataChannel, "readyState" | "bufferedAmount" | "close" | "onmessage" | "onclose" | "onopen"> & { send(data: string): void };

export interface DrawDeps {
  selfId(): MemberId | null;
  now?(): number;
  /** The draw channel to `member` closed while its link may still be up: open another if this side should. */
  reopen?(member: MemberId): void;
  /** Largest message `member`'s end takes, or 0 when unknown. */
  maxMessageSize?(member: MemberId): number;
  setTimeout?(fn: () => void, ms: number): unknown;
  clearTimeout?(id: unknown): void;
}

interface Out {
  dc: Channel;
  /** Frames waiting behind a snapshot, in order. */
  queue: string[];
  timer: unknown;
}

/** One share's ink as its owner last said: `v` is the stream it belongs to. */
interface Slot {
  v: string;
  board: InkBoard;
}

/** Our stroke in progress on someone else's share, shown before the owner echoes it back. */
interface Provisional {
  v: string;
  g: number;
  points: number[];
}

interface Marks {
  pointer: { x: number; y: number; at: number } | null;
  pings: { x: number; y: number; at: number }[];
}

export class Draw {
  private readonly outs = new Map<MemberId, Out>();
  /** Ink per share, ours included, keyed by owner. Shown only while it matches the advertised stream. */
  private readonly slots = new Map<MemberId, Slot>();
  /** The share stream each friend's signaling says it shows. */
  private readonly advertised = new Map<MemberId, string>();
  /** Our own share while we have one: we sequence its ink. */
  private own: { me: MemberId; v: string } | null = null;
  /** Our current gesture per share, from this tab's pen or Streamroom Glass. */
  private readonly gestures = new Map<MemberId, { v: string; g: number }>();
  private readonly provisional = new Map<MemberId, Provisional>();
  private readonly marks = new Map<MemberId, Map<MemberId, Marks>>();
  /** Ink submissions taken per author in the current second, on our share. */
  private readonly rates = new Map<MemberId, { at: number; n: number }>();
  private readonly lastPing = new Map<MemberId, number>();
  private readonly listeners = new Set<() => void>();
  private readonly eventListeners = new Set<(event: DrawEvent) => void>();
  private lastOwnPing = -Infinity;
  /** One counter for every gesture this tab starts, so gestures from the pen and Glass never share a number. */
  private nextG = 1;

  constructor(private readonly deps: DrawDeps) {}

  private get selfId(): MemberId | null {
    return this.deps.selfId();
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : performance.now();
  }

  // ---------------------------------------------------------------------------
  // Channels

  channel(member: MemberId, dc: Channel): void {
    // A newer channel from the same friend means the old one is finished.
    if (this.outs.has(member)) {
      const old = this.outs.get(member)!.dc;
      this.lost(member, false);
      old.close();
    }
    const out: Out = { dc, queue: [], timer: null };
    this.outs.set(member, out);
    dc.onmessage = (ev) => {
      if (this.outs.get(member) === out) this.receive(member, ev.data);
    };
    dc.onclose = () => {
      if (this.outs.get(member) === out) this.lost(member, true);
    };
    dc.onopen = () => {
      if (this.outs.get(member) === out) this.snapshotTo(member);
    };
    if (dc.readyState === "open") this.snapshotTo(member);
  }

  has(member: MemberId): boolean {
    return this.outs.has(member);
  }

  /** The link to `member` closed: everything that came over it goes. */
  linkClosed(member: MemberId): void {
    this.lost(member, false);
  }

  private lost(member: MemberId, reopen: boolean): void {
    const out = this.outs.get(member);
    if (!out) return;
    out.dc.onmessage = null;
    out.dc.onclose = null;
    out.dc.onopen = null;
    if (out.timer !== null) (this.deps.clearTimeout ?? clearTimeout)(out.timer as number);
    this.outs.delete(member);
    this.lastPing.delete(member);
    this.rates.delete(member);
    // Their stroke in progress on our share ends where it got to.
    const open = this.own && this.slots.get(this.own.me)?.board.open(member);
    if (open) this.admit(member, { t: "up", g: open.g });
    // Their share's ink came over this channel; its video went with the link. A reopened channel brings a fresh snapshot.
    this.dropSlot(member);
    this.forgetMarks(member);
    this.event({ k: "forget", member });
    this.changed();
    if (reopen) this.deps.reopen?.(member);
  }

  /** A snapshot frame couldn't go out: start this channel over. */
  private fail(member: MemberId): void {
    const out = this.outs.get(member);
    if (!out) return;
    this.lost(member, true);
    try {
      out.dc.close();
    } catch {
      // Already closing.
    }
  }

  private snapshotTo(member: MemberId): void {
    const own = this.own;
    const out = this.outs.get(member);
    if (!own || !out) return;
    const limit = Math.min(MAX_INK_FRAME, this.deps.maxMessageSize?.(member) || MAX_INK_FRAME);
    const ink = (a: MemberId, m: InkOp) => encodeDraw({ t: "ink", v: own.v, a, m });
    const frames = [encodeDraw({ t: "begin", v: own.v })];
    for (const { a, m } of snapshotOps(this.ownStrokes(), (a, m) => ink(a, m).length <= limit)) frames.push(ink(a, m));
    // Anything queued is from an older picture of the board, which this one replaces.
    out.queue = frames;
    this.pump(member);
  }

  private pump(member: MemberId): void {
    const out = this.outs.get(member);
    if (!out) return;
    if (out.timer !== null) (this.deps.clearTimeout ?? clearTimeout)(out.timer as number);
    out.timer = null;
    while (out.queue.length > 0) {
      if (out.dc.readyState !== "open") return;
      if (out.dc.bufferedAmount >= SNAPSHOT_BUFFER) {
        out.timer = (this.deps.setTimeout ?? setTimeout)(() => this.pump(member), SNAPSHOT_RETRY_MS);
        return;
      }
      try {
        out.dc.send(out.queue.shift()!);
      } catch {
        return this.fail(member);
      }
    }
  }

  /** Sends a persistent ink message to one friend, failing the channel on transport error so a fresh snapshot converges. */
  private sendTo(member: MemberId, msg: DrawMessage, deferFail?: MemberId[]): boolean {
    const out = this.outs.get(member);
    if (!out || out.dc.readyState !== "open") return false;
    const data = encodeDraw(msg);
    if (out.queue.length > 0) {
      out.queue.push(data);
      return true;
    }
    try {
      out.dc.send(data);
      return true;
    } catch {
      if (deferFail) deferFail.push(member);
      else this.fail(member);
      return false;
    }
  }

  private broadcast(msg: OwnerMessage): void {
    const failed: MemberId[] = [];
    for (const member of [...this.outs.keys()]) this.sendTo(member, msg, failed);
    for (const member of failed) this.fail(member);
  }

  // ---------------------------------------------------------------------------
  // Shares

  /**
   * Who we are, the stream we share (or null), and the stream each friend's signaling advertises.
   * Call whenever any of them may have changed; nothing happens unless one did.
   */
  sync(self: MemberId | null, share: string | null, advertised: ReadonlyMap<MemberId, string | null>): void {
    let changed = false;
    const own = self && share ? { me: self, v: share } : null;
    if (own?.me !== this.own?.me || own?.v !== this.own?.v) {
      const old = this.own;
      if (old) {
        if (old.me === self) this.broadcast({ t: "end", v: old.v });
        this.dropSlot(old.me);
      }
      this.own = own;
      this.rates.clear();
      if (own) {
        this.slots.set(own.me, { v: own.v, board: new InkBoard() });
        this.broadcast({ t: "begin", v: own.v });
      }
      changed = true;
    }
    for (const [member, v] of this.advertised) {
      if (advertised.get(member) === v) continue;
      // A stop or a new stream retires the stream it replaces, not ink already waiting for the new one.
      if (this.slots.get(member)?.v === v) this.dropSlot(member);
      this.advertised.delete(member);
      changed = true;
    }
    for (const [member, v] of advertised) {
      if (v === null || this.advertised.get(member) === v) continue;
      this.advertised.set(member, v);
      changed = true;
    }
    if (changed) this.changed();
  }

  private dropSlot(owner: MemberId): void {
    this.slots.delete(owner);
    this.provisional.delete(owner);
    this.gestures.delete(owner);
  }

  /** The ink shown on `share`: its owner's board for the stream on stage, if we have it. */
  private board(share: MemberId): InkBoard | null {
    const slot = this.slots.get(share);
    if (!slot) return null;
    const v = this.own?.me === share ? this.own.v : this.advertised.get(share);
    return slot.v === v ? slot.board : null;
  }

  private ownStrokes(): readonly InkStroke[] {
    return (this.own && this.slots.get(this.own.me)?.board.strokes) || [];
  }

  /** Our own share's ink right now, for Streamroom Glass. */
  ownInk(): { me: MemberId; v: string; strokes: readonly InkStroke[] } | null {
    return this.own && { ...this.own, strokes: this.ownStrokes() };
  }

  // ---------------------------------------------------------------------------
  // Incoming

  private receive(member: MemberId, data: unknown): void {
    const msg = parseDraw(data);
    if (!msg) return;
    switch (msg.t) {
      case "move":
      case "leave":
      case "ping":
        if (msg.t === "ping") {
          // Each ping reaches the toast, the tone and Streamroom Glass, so a peer sending them faster
          // than anyone clicks is cut down here.
          const at = this.now();
          if (at - (this.lastPing.get(member) ?? -Infinity) < PING_RECEIVE_GAP_MS) return;
          this.lastPing.set(member, at);
        }
        this.mark(member, msg);
        return;
      case "down":
      case "line":
      case "up":
      case "undo":
      case "clear":
        return this.submitted(member, msg);
      default:
        return this.fromOwner(member, msg);
    }
  }

  /** A friend's ink for our share. */
  private submitted(author: MemberId, msg: SubmitMessage): void {
    const own = this.own;
    if (!own || msg.s !== own.me) return;
    if (msg.v !== own.v) {
      // Drawn on a stream we no longer show.
      if (msg.t === "down") this.sendTo(author, { t: "reject", v: msg.v, g: msg.g });
      return;
    }
    const op: InkOp =
      msg.t === "down" || msg.t === "line" ? { t: msg.t, g: msg.g, x: msg.x, y: msg.y } : msg.t === "up" ? { t: "up", g: msg.g } : { t: msg.t };
    if (this.admit(author, op) === "rejected" && msg.t === "down") this.sendTo(author, { t: "reject", v: own.v, g: msg.g });
  }

  /** Takes ink into our share's board, and tells everyone what it took. */
  private admit(author: MemberId, op: InkOp): "applied" | "ignored" | "rejected" {
    const own = this.own;
    const slot = own && this.slots.get(own.me);
    if (!own || !slot) return "ignored";
    const at = this.now();
    let rate = this.rates.get(author);
    if (!rate || at - rate.at >= 1000) this.rates.set(author, (rate = { at, n: 0 }));
    rate.n++;
    if (op.t === "line" && rate.n > INK_RATE) return "ignored";
    const result = slot.board.apply(author, op);
    if (result !== "applied") return result;
    this.broadcast({ t: "ink", v: own.v, a: author, m: op });
    this.inked(own.me, author, op);
    return result;
  }

  private fromOwner(owner: MemberId, msg: OwnerMessage): void {
    const me = this.selfId;
    switch (msg.t) {
      case "begin":
        // Always a whole new picture of the board, even for the same stream.
        this.dropSlot(owner);
        this.slots.set(owner, { v: msg.v, board: new InkBoard() });
        return this.changed();
      case "end":
        if (this.slots.get(owner)?.v === msg.v) this.dropSlot(owner);
        return this.changed();
      case "reject": {
        const gesture = this.gestures.get(owner);
        const prov = this.provisional.get(owner);
        const ours = (gesture?.v === msg.v && gesture.g === msg.g) || (prov?.v === msg.v && prov.g === msg.g);
        if (!ours) return;
        if (gesture?.g === msg.g) this.gestures.delete(owner);
        if (prov?.g === msg.g) this.provisional.delete(owner);
        // Refused because the share moved to a new stream: nothing is full, and the new stream's ink follows.
        if (this.advertised.get(owner) === msg.v) this.event({ k: "rejected", share: owner });
        return this.changed();
      }
      case "ink": {
        const slot = this.slots.get(owner);
        if (!slot || slot.v !== msg.v) return;
        const prov = this.provisional.get(owner);
        const drawn = (b: InkBoard) => prov !== undefined && me !== null && b.strokes.some((s) => s.a === me && s.g === prov.g);
        const had = drawn(slot.board);
        if (slot.board.apply(msg.a, msg.m) !== "applied") return;
        if (prov && msg.a === me && msg.m.t === "up" && msg.m.g === prov.g) this.provisional.delete(owner);
        else if (prov && had && !drawn(slot.board)) {
          // Undone, cleared or wiped while we were still drawing it: the rest of that gesture goes nowhere.
          this.provisional.delete(owner);
          if (this.gestures.get(owner)?.g === prov.g) this.gestures.delete(owner);
        }
        return this.inked(owner, msg.a, msg.m);
      }
    }
  }

  /** Ink a share took: the author's pointer follows their pen. */
  private inked(share: MemberId, author: MemberId, m: InkOp): void {
    if (m.t === "down" || m.t === "line") {
      const marks = this.marksFor(share, author);
      if (marks) marks.pointer = { x: m.x, y: m.y, at: this.now() };
    }
    this.event({ k: "ink", share, a: author, m });
    this.changed();
  }

  // ---------------------------------------------------------------------------
  // Pointers and pings

  private marksFor(share: MemberId, author: MemberId): Marks | null {
    let byAuthor = this.marks.get(share);
    if (!byAuthor) {
      if (this.marks.size >= MAX_SHARES) return null;
      this.marks.set(share, (byAuthor = new Map()));
    }
    let marks = byAuthor.get(author);
    if (!marks) byAuthor.set(author, (marks = { pointer: null, pings: [] }));
    return marks;
  }

  private mark(author: MemberId, msg: PointerMessage): void {
    const marks = this.marksFor(msg.s, author);
    if (!marks) return;
    const now = this.now();
    if (msg.t === "move") marks.pointer = { x: msg.x, y: msg.y, at: now };
    else if (msg.t === "leave") marks.pointer = null;
    else {
      marks.pings.push({ x: msg.x, y: msg.y, at: now });
      if (marks.pings.length > MAX_PINGS) marks.pings.shift();
    }
    this.event({ k: "mark", author, msg });
    this.changed();
  }

  private forgetMarks(member: MemberId): void {
    this.marks.delete(member);
    for (const [share, byAuthor] of this.marks) {
      byAuthor.delete(member);
      if (byAuthor.size === 0) this.marks.delete(share);
    }
  }

  /** Point or ping something ourselves: shown here at once and sent to everyone. */
  send(msg: PointerMessage): void {
    const self = this.selfId;
    if (self === null) return;
    if (msg.t === "ping") {
      // One gap across every screen, so switching tabs between two quick pings can't make one that
      // only we would see.
      const at = this.now();
      if (at - this.lastOwnPing < PING_EVERY_MS) return;
      this.lastOwnPing = at;
    }
    this.mark(self, msg);
    const data = encodeDraw(msg);
    for (const out of this.outs.values()) {
      if (out.dc.readyState !== "open") continue;
      if (msg.t === "move" && out.dc.bufferedAmount > MOVE_BUFFER_LIMIT) continue;
      if (out.queue.length > 0) {
        if (msg.t !== "move") out.queue.push(data);
        continue;
      }
      try {
        out.dc.send(data);
      } catch {
        // Closing; onclose cleans up.
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Our ink

  /** Our ink can reach `share`'s owner: our own share, or a friend's whose channel is open and whose board matches the stream on stage. */
  ready(share: MemberId): boolean {
    if (this.own?.me === share) return true;
    return this.outs.get(share)?.dc.readyState === "open" && this.board(share) !== null;
  }

  status(share: MemberId): InkStatus {
    const me = this.selfId;
    const board = this.board(share);
    return {
      ready: this.ready(share),
      mine: me !== null && ((board?.has(me) ?? false) || this.provisional.has(share)),
      any: board !== null && !board.empty,
    };
  }

  /** Start a stroke. Our gesture in progress on that share, from the pen or Glass, ends first. */
  penDown(share: MemberId, x: number, y: number): PenResult {
    const me = this.selfId;
    this.endGesture(share);
    if (me === null || !this.ready(share)) return { ok: false, why: "offline" };
    const g = this.nextG++;
    if (this.own?.me === share) {
      const v = this.own.v;
      if (this.admit(me, { t: "down", g, x, y }) === "rejected") {
        this.event({ k: "rejected", share });
        this.changed();
        return { ok: false, why: "full" };
      }
      this.gestures.set(share, { v, g });
      return { ok: true, gesture: { share, v, g } };
    }
    const v = this.slots.get(share)!.v;
    if (!this.sendTo(share, { t: "down", s: share, v, g, x, y })) return { ok: false, why: "offline" };
    this.gestures.set(share, { v, g });
    this.provisional.set(share, { v, g, points: [round4(x), round4(y)] });
    this.changed();
    return { ok: true, gesture: { share, v, g } };
  }

  penLine(gesture: Gesture, x: number, y: number): void {
    const { share, v, g } = gesture;
    if (!this.current(gesture)) return;
    if (this.own?.me === share) {
      this.admit(this.selfId!, { t: "line", g, x, y });
      return;
    }
    if (!this.sendTo(share, { t: "line", s: share, v, g, x, y })) return;
    const prov = this.provisional.get(share);
    if (prov?.g === g) {
      prov.points.push(round4(x), round4(y));
      this.changed();
    }
  }

  penUp(gesture: Gesture): void {
    const { share, v, g } = gesture;
    if (!this.current(gesture)) return;
    this.gestures.delete(share);
    // Our provisional copy stays until the owner's echo of this "up" replaces it.
    if (this.own?.me === share) this.admit(this.selfId!, { t: "up", g });
    else this.sendTo(share, { t: "up", s: share, v, g });
  }

  private current(gesture: Gesture): boolean {
    const now = this.gestures.get(gesture.share);
    return now !== undefined && now.v === gesture.v && now.g === gesture.g;
  }

  private endGesture(share: MemberId): void {
    const now = this.gestures.get(share);
    if (now) this.penUp({ share, ...now });
  }

  /** Take back our newest stroke on `share`. Waits for the owner, so nothing is guessed. */
  undo(share: MemberId): void {
    this.erase(share, "undo");
  }

  /** Clear all our ink on `share`. */
  clearMine(share: MemberId): void {
    this.erase(share, "clear");
  }

  private erase(share: MemberId, t: "undo" | "clear"): void {
    const me = this.selfId;
    if (me === null || !this.ready(share)) return;
    if (this.own?.me === share) {
      this.gestures.delete(share);
      this.admit(me, { t });
      return;
    }
    this.sendTo(share, { t, s: share, v: this.slots.get(share)!.v });
  }

  /** Clear everyone's ink on our own share. */
  wipe(): void {
    const me = this.selfId;
    if (!this.own || me === null) return;
    this.gestures.delete(this.own.me);
    this.admit(me, { t: "wipe" });
  }

  // ---------------------------------------------------------------------------
  // Painting and listeners

  /** What to paint on `share` at `now`. Drops pointers and pings that have gone. */
  scene(share: MemberId, now: number): Scene {
    const me = this.selfId;
    const prov = this.provisional.get(share);
    const strokes: Scene["strokes"] = [];
    for (const s of this.board(share)?.strokes ?? []) {
      // While our copy of the stroke is painted, the owner's echo of it isn't painted twice.
      if (prov && s.a === me && s.g === prov.g) continue;
      strokes.push({ author: s.a, points: s.points });
    }
    if (prov && me !== null && prov.v === this.slots.get(share)?.v) strokes.push({ author: me, points: prov.points });
    const pointers: Scene["pointers"] = [];
    const pings: Scene["pings"] = [];
    const byAuthor = this.marks.get(share);
    for (const [author, marks] of byAuthor ?? []) {
      if (marks.pointer && now - marks.pointer.at >= POINTER_IDLE_MS) marks.pointer = null;
      marks.pings = marks.pings.filter((ping) => now - ping.at < PING_MS);
      if (!marks.pointer && marks.pings.length === 0) {
        byAuthor!.delete(author);
        continue;
      }
      if (marks.pointer) pointers.push({ author, x: marks.pointer.x, y: marks.pointer.y });
      for (const ping of marks.pings) pings.push({ author, x: ping.x, y: ping.y, age: now - ping.at });
    }
    if (byAuthor?.size === 0) this.marks.delete(share);
    return { strokes, pointers, pings, live: pointers.length > 0 || pings.length > 0 };
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Told about every accepted change, synchronously, even in a hidden tab. */
  onEvent(fn: (event: DrawEvent) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  private event(event: DrawEvent): void {
    for (const fn of this.eventListeners) {
      try {
        fn(event);
      } catch (err) {
        // One listener failing mustn't keep the others, or the repaint, from hearing about it.
        console.error(err);
      }
    }
  }

  close(): void {
    for (const member of [...this.outs.keys()]) {
      const dc = this.outs.get(member)!.dc;
      this.lost(member, false);
      dc.close();
    }
    this.own = null;
    this.slots.clear();
    this.advertised.clear();
    this.gestures.clear();
    this.provisional.clear();
    this.marks.clear();
    this.event({ k: "clear" });
    this.changed();
  }

  private changed(): void {
    for (const fn of this.listeners) fn();
  }
}

/** Where an object-fit: contain picture of videoW×videoH sits inside a boxW×boxH element. */
export function contentRect(boxW: number, boxH: number, videoW: number, videoH: number): { x: number; y: number; w: number; h: number } {
  if (videoW <= 0 || videoH <= 0 || boxW <= 0 || boxH <= 0) return { x: 0, y: 0, w: boxW, h: boxH };
  // Fit the limiting side exactly, so the picture's edges land on the box's edges.
  const wide = boxW * videoH <= boxH * videoW;
  const w = wide ? boxW : (videoW * boxH) / videoH;
  const h = wide ? (videoH * boxW) / videoW : boxH;
  return { x: (boxW - w) / 2, y: (boxH - h) / 2, w, h };
}

const COLORS = ["#f4b860", "#ef6f5e", "#6fd3c4", "#8fb4ff", "#d58cf0", "#9be07a", "#ffd166", "#ff8fb1"] as const;

/** The same member gets the same color in every tab. */
export function colorFor(member: MemberId): string {
  let h = 5381;
  for (let i = 0; i < member.length; i++) h = ((h * 33) ^ member.charCodeAt(i)) >>> 0;
  return COLORS[h % COLORS.length]!;
}
