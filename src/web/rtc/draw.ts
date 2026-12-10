// Draw: live pointers, pings and ink over a shared screen, on a "draw" data channel to every peer.
//
// Pointers and pings go from each member straight to everyone and fade. Ink stays until its author
// undoes or clears it, so everyone must agree on it: the share's owner is the one place it changes.
// Authors submit ink to the owner, the owner admits it into its board (ink.ts) and broadcasts what
// it took, and every viewer's copy of that share's ink is the owner's log replayed in the owner's order.
// Coordinates are fractions (0–1) of the shared picture, so screens and windows of any size line up.

import { isMemberId, type MemberId } from "../../shared/protocol.ts";
import { InkBoard, MAX_AUTHOR_POINTS, MAX_BOARD_POINTS, MAX_STROKE_POINTS, SNAPSHOT_POINTS, type InkOp, type InkStroke, isGesture, parseInkOp, round4, wireOp } from "./ink.ts";

export const DRAW_LABEL = "draw";
export const DRAW_VERSION = 2;

/** Advertises draw protocol capability on channel open; pre-v2 (`main`) tabs ignore unknown frames. */
export type HelloMessage = { t: "hi"; v: number };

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

export type DrawMessage = HelloMessage | PointerMessage | SubmitMessage | OwnerMessage;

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
/** The owner takes at most this many ink ops (down + line) per author per second; excess points are dropped. */
export const INK_RATE = 200;
/** The owner takes at most this many new strokes (`down`) per author per second, across channel replacements. */
export const DOWN_RATE = 20;
/** Reject replies sent back to one author per second, capping amplification from over-budget floods. */
export const REJECT_RATE = 20;
/** Snapshot frames carry points; every other message is small. */
export const MAX_INK_FRAME = 4096;
export const MAX_FRAME = 1024;
/** A snapshot waits while this much is still unsent on the channel. */
export const SNAPSHOT_BUFFER = 256 * 1024;
/** Queued owner frames past this size reset the peer's channel so it catches up with a fresh snapshot. */
export const OUT_QUEUE_LIMIT = 1024 * 1024;
const SNAPSHOT_RETRY_MS = 50;
/** How long an open draw channel may go without `hi` (or any v2 frame) before we assume an older tab. */
export const COMPAT_WAIT_MS = 3000;
/** Rooms hold at most 10 members; pointers for more shares or authors than this are bounded. */
const MAX_SHARES = 16;
export const MAX_MARK_AUTHORS = 16;
/** Keep several in-flight provisional gestures per share so quick strokes don't blink out. */
const MAX_PROVISIONAL = 8;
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
    case "hi":
      return typeof m.v === "number" && Number.isSafeInteger(m.v) && m.v >= DRAW_VERSION ? { t: "hi", v: m.v } : null;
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

/** Recognizes a stroke or clear frame from a pre-persistent-ink tab (`main`), which lacks `v`/`g`. */
export function isLegacyDraw(data: unknown): MemberId | null {
  if (typeof data !== "string" || data.length > 200) return null;
  let v: unknown;
  try {
    v = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const m = v as Record<string, unknown>;
  if (!isMemberId(m.s) || m.v !== undefined) return null;
  if (m.t === "down" || m.t === "line") {
    return coord(m.x) !== null && coord(m.y) !== null && m.g === undefined ? m.s : null;
  }
  if ((m.t === "up" && m.g === undefined) || m.t === "clear") return m.s;
  return null;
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
  | { k: "ink"; share: MemberId; a: MemberId; m: InkOp; glassG?: number }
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

interface FrozenStroke {
  readonly a: MemberId;
  readonly g: number;
  readonly points: readonly number[];
  readonly open: boolean;
}

/** Streams a frozen board picture (`begin`, then `pts` / `up` per stroke) without materializing every frame upfront. */
interface SnapshotCursor {
  readonly v: string;
  readonly limit: number;
  began: boolean;
  readonly strokes: readonly FrozenStroke[];
  strokeIdx: number;
  pointIdx: number;
  needUp: boolean;
}

function nextSnapshotFrame(snap: SnapshotCursor): { data: string; done: boolean } {
  if (!snap.began) {
    snap.began = true;
    return { data: encodeDraw({ t: "begin", v: snap.v }), done: snap.strokes.length === 0 };
  }
  const s = snap.strokes[snap.strokeIdx]!;
  if (snap.needUp) {
    snap.needUp = false;
    snap.strokeIdx++;
    snap.pointIdx = 0;
    return {
      data: encodeDraw({ t: "ink", v: snap.v, a: s.a, m: { t: "up", g: s.g } }),
      done: snap.strokeIdx >= snap.strokes.length,
    };
  }
  const first = snap.pointIdx === 0;
  let n = Math.min(SNAPSHOT_POINTS, (s.points.length - snap.pointIdx) / 2);
  let data: string;
  for (;;) {
    const p = s.points.slice(snap.pointIdx, snap.pointIdx + n * 2);
    const m: InkOp = first ? { t: "pts", g: s.g, n: 1, p } : { t: "pts", g: s.g, p };
    data = encodeDraw({ t: "ink", v: snap.v, a: s.a, m });
    if (n <= 1 || data.length <= snap.limit) break;
    n = Math.ceil(n / 2);
  }
  snap.pointIdx += n * 2;
  if (snap.pointIdx >= s.points.length) {
    if (!s.open) {
      snap.needUp = true;
    } else {
      snap.strokeIdx++;
      snap.pointIdx = 0;
    }
  }
  return { data, done: !snap.needUp && snap.strokeIdx >= snap.strokes.length };
}

interface Out {
  dc: Channel;
  /** Active frozen snapshot streaming ahead of the live tail, or null once done. */
  snapshot: SnapshotCursor | null;
  /** Live owner messages for our share waiting behind a snapshot or full buffer, in order. */
  queue: string[];
  bytes: number;
  timer: unknown;
  /** True once we have sent our v2 `hi` hello on this channel. */
  hiSent: boolean;
  /** True once `hi` or any persistent-ink (v2) message arrived on this channel. */
  v2: boolean;
  /** True if a pre-v2 stroke/clear frame arrived before this peer was verified as v2. */
  legacy: boolean;
  /** True if this channel stayed open past COMPAT_WAIT_MS without any v2 hello or frame. */
  noHi: boolean;
  compatTimer: unknown;
}

interface Rate {
  at: number;
  ops: number;
  downs: number;
  rejects: number;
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
  limit: number;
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
  private readonly provisional = new Map<MemberId, Provisional[]>();
  private readonly marks = new Map<MemberId, Map<MemberId, Marks>>();
  /** Ink submissions and reject replies per author in the current second, on our share. Survives channel replacement. */
  private readonly rates = new Map<MemberId, Rate>();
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
    const out: Out = { dc, snapshot: null, queue: [], bytes: 0, timer: null, hiSent: false, v2: false, legacy: false, noHi: false, compatTimer: null };
    this.outs.set(member, out);
    dc.onmessage = (ev) => {
      if (this.outs.get(member) === out) this.receive(member, ev.data);
    };
    dc.onclose = () => {
      if (this.outs.get(member) === out) this.lost(member, true);
    };
    dc.onopen = () => {
      if (this.outs.get(member) === out) this.onOpen(member, out);
    };
    if (dc.readyState === "open") this.onOpen(member, out);
  }

  private onOpen(member: MemberId, out: Out): void {
    if (out.dc.readyState !== "open") return;
    if (!out.hiSent && this.selfId !== null) {
      out.hiSent = true;
      try {
        out.dc.send(encodeDraw({ t: "hi", v: DRAW_VERSION }));
      } catch {
        return this.fail(member, out);
      }
    }
    if (this.outs.get(member) !== out) return;
    this.snapshotTo(member);
    if (this.outs.get(member) !== out) return;
    this.checkCompat(member);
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
    this.clearQueue(out);
    this.clearCompatTimer(out);
    this.outs.delete(member);
    this.lastPing.delete(member);
    // Keep this.rates for the current share so channel replacement cannot refresh an author's rate window.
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

  /** A snapshot or live owner frame couldn't go out: start this channel over. */
  private fail(member: MemberId, expected?: Out): void {
    const out = this.outs.get(member);
    if (!out || (expected && out !== expected)) return;
    this.lost(member, true);
    try {
      out.dc.close();
    } catch {
      // Already closing.
    }
  }

  private clearCompatTimer(out: Out): void {
    if (out.compatTimer !== null) (this.deps.clearTimeout ?? clearTimeout)(out.compatTimer as number);
    out.compatTimer = null;
  }

  /** Watches an open channel: if no v2 `hi` (or other v2 frame) arrives, the peer is likely on an older tab. */
  private checkCompat(member: MemberId): void {
    const out = this.outs.get(member);
    if (!out) return;
    if (out.dc.readyState !== "open" || out.v2) {
      this.clearCompatTimer(out);
      if (out.noHi) {
        out.noHi = false;
        this.changed();
      }
      return;
    }
    if (out.compatTimer !== null || out.noHi) return;
    out.compatTimer = (this.deps.setTimeout ?? setTimeout)(() => {
      out.compatTimer = null;
      if (this.outs.get(member) !== out || out.dc.readyState !== "open" || out.v2) return;
      out.noHi = true;
      this.changed();
    }, COMPAT_WAIT_MS);
  }

  /** Peers detected as running an incompatible older draw protocol for `share`. */
  incompatible(share: MemberId): MemberId[] {
    if (!this.isKnownShare(share)) return [];
    const list: MemberId[] = [];
    const owner = this.outs.get(share);
    if (owner && !owner.v2 && (owner.noHi || owner.legacy)) list.push(share);
    for (const [member, out] of this.outs) {
      if (member === share) continue;
      if (!out.v2 && (out.noHi || out.legacy)) list.push(member);
    }
    return list;
  }

  private clearQueue(out: Out): void {
    if (out.timer !== null) (this.deps.clearTimeout ?? clearTimeout)(out.timer as number);
    out.timer = null;
    out.snapshot = null;
    out.queue.length = 0;
    out.bytes = 0;
  }

  private snapshotTo(member: MemberId): void {
    const own = this.own;
    const out = this.outs.get(member);
    if (!own || !out) return;
    const limit = Math.min(MAX_INK_FRAME, this.deps.maxMessageSize?.(member) || MAX_INK_FRAME);
    const strokes: FrozenStroke[] = this.ownStrokes().map((s) => ({
      a: s.a,
      g: s.g,
      // Closed strokes are immutable; slice only open strokes so later lines don't leak into this frozen picture.
      points: s.open ? s.points.slice() : s.points,
      open: s.open,
    }));
    // Anything queued is from an older picture of the board, which this one replaces.
    this.clearQueue(out);
    out.snapshot = { v: own.v, limit, began: false, strokes, strokeIdx: 0, pointIdx: 0, needUp: false };
    this.pump(member);
  }

  private pump(member: MemberId): void {
    const out = this.outs.get(member);
    if (!out) return;
    if (out.timer !== null) (this.deps.clearTimeout ?? clearTimeout)(out.timer as number);
    out.timer = null;
    while (out.snapshot !== null || out.queue.length > 0) {
      if (out.dc.readyState !== "open") return;
      if (out.dc.bufferedAmount >= SNAPSHOT_BUFFER) {
        out.timer = (this.deps.setTimeout ?? setTimeout)(() => this.pump(member), SNAPSHOT_RETRY_MS);
        return;
      }
      let data: string;
      if (out.snapshot !== null) {
        const step = nextSnapshotFrame(out.snapshot);
        data = step.data;
        if (step.done) out.snapshot = null;
      } else {
        data = out.queue.shift()!;
        out.bytes -= data.length;
      }
      try {
        out.dc.send(data);
      } catch {
        return this.fail(member, out);
      }
    }
  }

  /** Sends an owner message for our share, behind any snapshot going out. Fails the channel on error or overflow. */
  private sendOwner(member: MemberId, msg: OwnerMessage, deferFail?: [MemberId, Out][]): boolean {
    const out = this.outs.get(member);
    if (!out || out.dc.readyState !== "open") return false;
    const data = encodeDraw(msg);
    if (out.snapshot !== null || out.queue.length > 0 || out.dc.bufferedAmount >= SNAPSHOT_BUFFER) {
      if (out.bytes + data.length > OUT_QUEUE_LIMIT) {
        if (deferFail) deferFail.push([member, out]);
        else this.fail(member, out);
        return false;
      }
      out.queue.push(data);
      out.bytes += data.length;
      if (out.timer === null) out.timer = (this.deps.setTimeout ?? setTimeout)(() => this.pump(member), SNAPSHOT_RETRY_MS);
      return true;
    }
    try {
      out.dc.send(data);
      return true;
    } catch {
      if (deferFail) deferFail.push([member, out]);
      else this.fail(member, out);
      return false;
    }
  }

  /** Sends an author submission straight onto the transport. Fails the channel on transport error. */
  private sendSubmit(member: MemberId, msg: SubmitMessage): boolean {
    const out = this.outs.get(member);
    if (!out || out.dc.readyState !== "open") return false;
    try {
      out.dc.send(encodeDraw(msg));
      return true;
    } catch {
      this.fail(member, out);
      return false;
    }
  }

  private broadcast(msg: OwnerMessage, deferFail?: [MemberId, Out][]): void {
    const failed = deferFail ?? [];
    for (const member of [...this.outs.keys()]) this.sendOwner(member, msg, failed);
    if (!deferFail) {
      for (const [member, out] of failed) this.fail(member, out);
    }
  }

  // ---------------------------------------------------------------------------
  // Shares

  /**
   * Who we are, the stream we share (or null), and the stream each friend's signaling advertises.
   * Call whenever any of them may have changed; nothing happens unless one did.
   */
  sync(self: MemberId | null, share: string | null, advertised: ReadonlyMap<MemberId, string | null>): void {
    let changed = false;
    if (self !== null) {
      for (const [member, out] of [...this.outs.entries()]) {
        if (!out.hiSent && out.dc.readyState === "open") {
          out.hiSent = true;
          try {
            out.dc.send(encodeDraw({ t: "hi", v: DRAW_VERSION }));
          } catch {
            this.fail(member, out);
            continue;
          }
          this.checkCompat(member);
        }
      }
    }
    const own = self && share ? { me: self, v: share } : null;
    if (own?.me !== this.own?.me || own?.v !== this.own?.v) {
      const old = this.own;
      // Drop obsolete queued frames for the previous share before sending end/begin.
      for (const out of this.outs.values()) this.clearQueue(out);
      this.own = null;
      this.rates.clear();
      if (old) {
        this.dropSlot(old.me);
        if (old.me === self) this.broadcast({ t: "end", v: old.v });
      }
      this.own = own;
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
    const out = this.outs.get(member);
    const msg = parseDraw(data);
    if (!msg) {
      const legacyShare = out && !out.v2 ? isLegacyDraw(data) : null;
      if (out && !out.v2 && legacyShare !== null && this.isKnownShare(legacyShare)) {
        const before = out.legacy;
        out.legacy = true;
        if (!before) this.changed();
      }
      return;
    }
    switch (msg.t) {
      case "hi":
        if (out) this.markV2(out);
        return;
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
        if (out) this.markV2(out);
        return this.submitted(member, msg);
      default:
        if (out) this.markV2(out);
        return this.fromOwner(member, msg);
    }
  }

  private markV2(out: Out): void {
    const wasIncompat = out.legacy || out.noHi;
    out.v2 = true;
    out.legacy = false;
    out.noHi = false;
    this.clearCompatTimer(out);
    if (wasIncompat) this.changed();
  }

  private rateFor(author: MemberId): Rate {
    const at = this.now();
    let rate = this.rates.get(author);
    if (!rate) {
      if (this.rates.size >= 64) {
        for (const [id, r] of this.rates) if (at - r.at >= 1000) this.rates.delete(id);
      }
      this.rates.set(author, (rate = { at, ops: 0, downs: 0, rejects: 0 }));
    } else if (at - rate.at >= 1000) {
      rate.at = at;
      rate.ops = 0;
      rate.downs = 0;
      rate.rejects = 0;
    }
    return rate;
  }

  private sendReject(author: MemberId, v: string, g: number): void {
    const rate = this.rateFor(author);
    if (rate.rejects >= REJECT_RATE) return;
    rate.rejects++;
    this.sendOwner(author, { t: "reject", v, g });
  }

  /** A friend's ink for our share. */
  private submitted(author: MemberId, msg: SubmitMessage): void {
    const own = this.own;
    if (!own || msg.s !== own.me) return;
    if (msg.v !== own.v) {
      // Drawn on a stream we no longer show.
      if (msg.t === "down") this.sendReject(author, msg.v, msg.g);
      return;
    }
    const op: InkOp =
      msg.t === "down" || msg.t === "line" ? { t: msg.t, g: msg.g, x: msg.x, y: msg.y } : msg.t === "up" ? { t: "up", g: msg.g } : { t: msg.t };
    if (this.admit(author, op) === "rejected" && msg.t === "down") this.sendReject(author, own.v, msg.g);
  }

  /** Takes ink into our share's board, and tells everyone what it took. */
  private admit(author: MemberId, op: InkOp, glassG?: number): "applied" | "ignored" | "rejected" {
    const own = this.own;
    const slot = own && this.slots.get(own.me);
    if (!own || !slot) return "ignored";
    // Per A7, up/undo/clear/wipe are never throttled.
    if (op.t === "down" || op.t === "line") {
      const rate = this.rateFor(author);
      if (op.t === "down") {
        if (rate.downs >= DOWN_RATE || rate.ops >= INK_RATE) return "rejected";
        rate.downs++;
        rate.ops++;
      } else {
        if (rate.ops >= INK_RATE) return "ignored";
        rate.ops++;
      }
    }
    const result = slot.board.apply(author, op);
    if (result !== "applied") return result;
    const failed: [MemberId, Out][] = [];
    this.broadcast({ t: "ink", v: own.v, a: author, m: op }, failed);
    this.inked(own.me, author, op, glassG);
    for (const [member, out] of failed) this.fail(member, out);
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
        const provs = this.provisional.get(owner);
        const provIdx = provs ? provs.findIndex((p) => p.v === msg.v && p.g === msg.g) : -1;
        const ours = (gesture?.v === msg.v && gesture.g === msg.g) || provIdx !== -1;
        if (!ours) return;
        if (gesture?.v === msg.v && gesture.g === msg.g) this.gestures.delete(owner);
        if (provs && provIdx !== -1) {
          provs.splice(provIdx, 1);
          if (provs.length === 0) this.provisional.delete(owner);
        }
        // Refused because the share moved to a new stream: nothing is full, and the new stream's ink follows.
        if (this.advertised.get(owner) === msg.v) this.event({ k: "rejected", share: owner });
        return this.changed();
      }
      case "ink": {
        const slot = this.slots.get(owner);
        if (!slot || slot.v !== msg.v) return;
        const provs = this.provisional.get(owner);
        const had = provs && me !== null ? new Set(provs.filter((p) => slot.board.strokes.some((s) => s.a === me && s.g === p.g)).map((p) => p.g)) : null;
        if (slot.board.apply(msg.a, msg.m) !== "applied") return;
        if (provs && me !== null) {
          for (let i = provs.length - 1; i >= 0; i--) {
            const p = provs[i]!;
            if (msg.a === me && msg.m.t === "up" && msg.m.g === p.g) {
              provs.splice(i, 1);
            } else if (had?.has(p.g) && !slot.board.strokes.some((s) => s.a === me && s.g === p.g)) {
              // Undone, cleared or wiped while we were still drawing it: the rest of that gesture goes nowhere.
              provs.splice(i, 1);
              if (this.gestures.get(owner)?.g === p.g) this.gestures.delete(owner);
            }
          }
          if (provs.length === 0) this.provisional.delete(owner);
        }
        return this.inked(owner, msg.a, msg.m);
      }
    }
  }

  /** Ink a share took: the author's pointer follows their pen on active shares. */
  private inked(share: MemberId, author: MemberId, m: InkOp, glassG?: number): void {
    if ((m.t === "down" || m.t === "line") && this.board(share) !== null) {
      const now = this.now();
      const marks = this.marksFor(share, author, now);
      if (marks) marks.pointer = { x: m.x, y: m.y, at: now };
    }
    this.event({ k: "ink", share, a: author, m, ...(glassG === undefined ? {} : { glassG }) });
    this.changed();
  }

  // ---------------------------------------------------------------------------
  // Pointers and pings

  private isKnownShare(share: MemberId): boolean {
    return share === this.selfId || share === this.own?.me || this.advertised.has(share) || this.slots.has(share) || this.outs.has(share);
  }

  private pruneAuthorMarks(byAuthor: Map<MemberId, Marks>, now: number): void {
    for (const [author, marks] of byAuthor) {
      if (marks.pointer && now - marks.pointer.at >= POINTER_IDLE_MS) marks.pointer = null;
      marks.pings = marks.pings.filter((ping) => now - ping.at < PING_MS);
      if (!marks.pointer && marks.pings.length === 0) byAuthor.delete(author);
    }
  }

  private marksFor(share: MemberId, author: MemberId, now: number): Marks | null {
    if (!this.isKnownShare(share)) return null;
    let byAuthor = this.marks.get(share);
    if (!byAuthor) {
      if (this.marks.size >= MAX_SHARES) {
        for (const [s, map] of this.marks) {
          this.pruneAuthorMarks(map, now);
          if (map.size === 0) this.marks.delete(s);
        }
        if (this.marks.size >= MAX_SHARES) return null;
      }
      this.marks.set(share, (byAuthor = new Map()));
    }
    const existing = byAuthor.get(author);
    if (existing) {
      // Refresh LRU order so active authors are evicted last.
      byAuthor.delete(author);
      byAuthor.set(author, existing);
      return existing;
    }
    if (byAuthor.size >= MAX_MARK_AUTHORS) {
      this.pruneAuthorMarks(byAuthor, now);
      if (byAuthor.size >= MAX_MARK_AUTHORS) {
        let evict: MemberId | null = null;
        for (const id of byAuthor.keys()) {
          if (id !== this.selfId && !this.outs.has(id)) {
            evict = id;
            break;
          }
        }
        evict ??= byAuthor.keys().next().value ?? null;
        if (evict !== null) byAuthor.delete(evict);
      }
    }
    const marks: Marks = { pointer: null, pings: [] };
    byAuthor.set(author, marks);
    return marks;
  }

  private mark(author: MemberId, msg: PointerMessage): void {
    const now = this.now();
    if (msg.t === "leave") {
      const byAuthor = this.marks.get(msg.s);
      const marks = byAuthor?.get(author);
      if (!marks || !marks.pointer) return;
      marks.pointer = null;
      if (marks.pings.length === 0) {
        byAuthor!.delete(author);
        if (byAuthor!.size === 0) this.marks.delete(msg.s);
      }
      this.event({ k: "mark", author, msg });
      this.changed();
      return;
    }
    const marks = this.marksFor(msg.s, author, now);
    if (!marks) return;
    if (msg.t === "move") marks.pointer = { x: msg.x, y: msg.y, at: now };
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
      mine: me !== null && ((board?.has(me) ?? false) || (this.provisional.get(share)?.length ?? 0) > 0),
      any: board !== null && !board.empty,
    };
  }

  /** Remaining points our provisional stroke on `share` may hold without exceeding stroke, author, or board caps. */
  private provisionalLimit(share: MemberId, me: MemberId, board: InkBoard): number {
    const provs = this.provisional.get(share) ?? [];
    let unacked = 0;
    for (const p of provs) {
      const committed = board.strokes.find((s) => s.a === me && s.g === p.g);
      unacked += Math.max(0, p.points.length / 2 - (committed?.points.length ?? 0) / 2);
    }
    const { points: authorPoints, boardPoints } = board.usage(me);
    return Math.max(1, Math.min(MAX_STROKE_POINTS, MAX_AUTHOR_POINTS - (authorPoints + unacked), MAX_BOARD_POINTS - (boardPoints + unacked)));
  }

  /** Start a stroke. Our gesture in progress on that share, from the pen or Glass, ends first. */
  penDown(share: MemberId, x: number, y: number, glassG?: number): PenResult {
    const me = this.selfId;
    this.endGesture(share);
    if (me === null || !this.ready(share)) return { ok: false, why: "offline" };
    const g = this.nextG++;
    if (this.own?.me === share) {
      const v = this.own.v;
      if (this.admit(me, { t: "down", g, x, y }, glassG) === "rejected") {
        this.event({ k: "rejected", share });
        this.changed();
        return { ok: false, why: "full" };
      }
      this.gestures.set(share, { v, g });
      return { ok: true, gesture: { share, v, g } };
    }
    const slot = this.slots.get(share)!;
    const v = slot.v;
    const limit = this.provisionalLimit(share, me, slot.board);
    if (!this.sendSubmit(share, { t: "down", s: share, v, g, x, y })) return { ok: false, why: "offline" };
    this.gestures.set(share, { v, g });
    let provs = this.provisional.get(share);
    if (!provs) this.provisional.set(share, (provs = []));
    provs.push({ v, g, points: [round4(x), round4(y)], limit });
    if (provs.length > MAX_PROVISIONAL) provs.shift();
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
    const prov = this.provisional.get(share)?.find((p) => p.v === v && p.g === g);
    if (!prov) return;
    const currentLen = prov.points.length / 2;
    if (currentLen >= prov.limit) return;
    const board = this.board(share);
    const me = this.selfId;
    if (board && me) {
      let unacked = 0;
      for (const p of this.provisional.get(share) ?? []) {
        const committed = board.strokes.find((s) => s.a === me && s.g === p.g);
        unacked += Math.max(0, p.points.length / 2 - (committed?.points.length ?? 0) / 2);
      }
      const { points: authorPoints, boardPoints } = board.usage(me);
      if (authorPoints + unacked >= MAX_AUTHOR_POINTS || boardPoints + unacked >= MAX_BOARD_POINTS) return;
    }
    if (!this.sendSubmit(share, { t: "line", s: share, v, g, x, y })) return;
    prov.points.push(round4(x), round4(y));
    this.changed();
  }

  penUp(gesture: Gesture): void {
    const { share, v, g } = gesture;
    if (!this.current(gesture)) return;
    this.gestures.delete(share);
    // Our provisional copy stays until the owner's echo of this "up" replaces it.
    if (this.own?.me === share) this.admit(this.selfId!, { t: "up", g });
    else this.sendSubmit(share, { t: "up", s: share, v, g });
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
    this.sendSubmit(share, { t, s: share, v: this.slots.get(share)!.v });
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
    const slotV = this.slots.get(share)?.v;
    const provs = (this.provisional.get(share) ?? []).filter((p) => p.v === slotV);
    const provGs = provs.length > 0 ? new Set(provs.map((p) => p.g)) : null;
    const strokes: Scene["strokes"] = [];
    for (const s of this.board(share)?.strokes ?? []) {
      // While our copy of a stroke is painted, the owner's echo of it isn't painted twice.
      if (provGs && s.a === me && provGs.has(s.g)) continue;
      strokes.push({ author: s.a, points: s.points });
    }
    if (me !== null) {
      for (const p of provs) strokes.push({ author: me, points: p.points });
    }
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
    this.rates.clear();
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
