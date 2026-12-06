// Draw: live pointers and fading pen strokes over a shared screen.
// Every member sends its own pointer and strokes to every peer on a "draw" data channel, so
// everyone watching a share sees everyone else's marks. Coordinates are fractions (0–1) of the
// shared picture, so screens and windows of any size line up.

import { isMemberId, type MemberId } from "../../shared/protocol.ts";

export const DRAW_LABEL = "draw";

/** `s` is the member whose share the mark is on. */
export type DrawMessage =
  | { t: "move"; s: MemberId; x: number; y: number }
  | { t: "down"; s: MemberId; x: number; y: number }
  | { t: "line"; s: MemberId; x: number; y: number }
  | { t: "up"; s: MemberId }
  | { t: "leave"; s: MemberId }
  | { t: "clear"; s: MemberId }
  /** "Look here": a pulse at one spot, from a click on the picture while the pen isn't picked up. */
  | { t: "ping"; s: MemberId; x: number; y: number };

/** A finished stroke stays fully visible this long, then fades out over STROKE_FADE_MS. */
export const STROKE_HOLD_MS = 2500;
export const STROKE_FADE_MS = 800;
/** A pointer that hasn't moved for this long disappears. */
export const POINTER_IDLE_MS = 5000;
/** An open stroke with no new point for this long counts as finished (its "up" was lost). */
export const STROKE_STALL_MS = 10_000;
export const MAX_STROKE_POINTS = 4000;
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
export const MAX_STROKES = 64;
/** Rooms hold at most 10 members; anything past this is junk from a misbehaving peer. */
const MAX_SHARES = 16;
const MAX_MESSAGE_CHARS = 200;
/** Pointer moves are dropped rather than queued behind this much unsent data. */
const MOVE_BUFFER_LIMIT = 64 * 1024;

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const round = (v: number) => Math.round(clamp01(v) * 10_000) / 10_000;

export function parseDraw(data: unknown): DrawMessage | null {
  if (typeof data !== "string" || data.length > MAX_MESSAGE_CHARS) return null;
  let v: unknown;
  try {
    v = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const m = v as Record<string, unknown>;
  if (!isMemberId(m.s)) return null;
  const s = m.s;
  switch (m.t) {
    case "move":
    case "down":
    case "line":
    case "ping": {
      if (typeof m.x !== "number" || typeof m.y !== "number" || !Number.isFinite(m.x) || !Number.isFinite(m.y)) return null;
      return { t: m.t, s, x: clamp01(m.x), y: clamp01(m.y) };
    }
    case "up":
    case "leave":
    case "clear":
      return { t: m.t, s };
    default:
      return null;
  }
}

export function encodeDraw(msg: DrawMessage): string {
  return JSON.stringify("x" in msg ? { ...msg, x: round(msg.x), y: round(msg.y) } : msg);
}

interface Stroke {
  /** Flat x, y pairs. */
  points: number[];
  lastAt: number;
  endedAt: number | null;
}

interface Marks {
  pointer: { x: number; y: number; at: number } | null;
  strokes: Stroke[];
  pings: { x: number; y: number; at: number }[];
}

export interface VisibleMarks {
  author: MemberId;
  pointer: { x: number; y: number } | null;
  strokes: { points: readonly number[]; alpha: number }[];
  /** `age` is how long ago the ping arrived, in ms. */
  pings: { x: number; y: number; age: number }[];
}

/** Who drew what on which share. Times come from the caller, so tests can drive the clock. */
export class DrawBoard {
  private readonly shares = new Map<MemberId, Map<MemberId, Marks>>();

  apply(author: MemberId, msg: DrawMessage, now: number): void {
    let byAuthor = this.shares.get(msg.s);
    if (!byAuthor) {
      if (this.shares.size >= MAX_SHARES) return;
      this.shares.set(msg.s, (byAuthor = new Map()));
    }
    let marks = byAuthor.get(author);
    if (!marks) byAuthor.set(author, (marks = { pointer: null, strokes: [], pings: [] }));
    const open = marks.strokes.at(-1)?.endedAt === null ? marks.strokes.at(-1)! : null;
    switch (msg.t) {
      case "move":
        marks.pointer = { x: msg.x, y: msg.y, at: now };
        return;
      case "down":
        if (open) open.endedAt = now;
        marks.strokes.push({ points: [msg.x, msg.y], lastAt: now, endedAt: null });
        if (marks.strokes.length > MAX_STROKES) marks.strokes.shift();
        marks.pointer = { x: msg.x, y: msg.y, at: now };
        return;
      case "line":
        if (open && open.points.length < MAX_STROKE_POINTS * 2) {
          open.points.push(msg.x, msg.y);
          open.lastAt = now;
        } else if (!open) {
          // The "down" went missing (joined mid-stroke): start from here.
          marks.strokes.push({ points: [msg.x, msg.y], lastAt: now, endedAt: null });
          if (marks.strokes.length > MAX_STROKES) marks.strokes.shift();
        }
        marks.pointer = { x: msg.x, y: msg.y, at: now };
        return;
      case "up":
        if (open) open.endedAt = now;
        return;
      case "leave":
        if (open) open.endedAt = now;
        marks.pointer = null;
        return;
      case "clear":
        marks.strokes = [];
        return;
      case "ping":
        marks.pings.push({ x: msg.x, y: msg.y, at: now });
        if (marks.pings.length > MAX_PINGS) marks.pings.shift();
        return;
    }
  }

  /** `member` left or its link closed: its marks go everywhere, and so does its share's slot. */
  forget(member: MemberId): void {
    this.shares.delete(member);
    for (const [share, byAuthor] of this.shares) {
      byAuthor.delete(member);
      if (byAuthor.size === 0) this.shares.delete(share);
    }
  }

  clearAll(): void {
    this.shares.clear();
  }

  /** What to paint on `share` at `now`. Drops whatever has faded out. */
  visible(share: MemberId, now: number): VisibleMarks[] {
    const byAuthor = this.shares.get(share);
    if (!byAuthor) return [];
    const out: VisibleMarks[] = [];
    for (const [author, marks] of byAuthor) {
      if (marks.pointer && now - marks.pointer.at >= POINTER_IDLE_MS) marks.pointer = null;
      const strokes: VisibleMarks["strokes"] = [];
      marks.strokes = marks.strokes.filter((stroke) => {
        const alpha = strokeAlpha(stroke, now);
        if (alpha <= 0) return false;
        strokes.push({ points: stroke.points, alpha });
        return true;
      });
      marks.pings = marks.pings.filter((ping) => now - ping.at < PING_MS);
      if (!marks.pointer && marks.strokes.length === 0 && marks.pings.length === 0) {
        byAuthor.delete(author);
        continue;
      }
      const pings = marks.pings.map((ping) => ({ x: ping.x, y: ping.y, age: now - ping.at }));
      out.push({ author, pointer: marks.pointer && { x: marks.pointer.x, y: marks.pointer.y }, strokes, pings });
    }
    if (byAuthor.size === 0) this.shares.delete(share);
    return out;
  }
}

function strokeAlpha(stroke: Stroke, now: number): number {
  const ended = stroke.endedAt ?? (now - stroke.lastAt >= STROKE_STALL_MS ? stroke.lastAt : null);
  if (ended === null) return 1;
  const age = now - ended;
  if (age < STROKE_HOLD_MS) return 1;
  return Math.max(0, 1 - (age - STROKE_HOLD_MS) / STROKE_FADE_MS);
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

/** Everything that changes the board, for the desktop glass (src/web/rtc/glass.ts). */
export type DrawEvent =
  | { k: "mark"; author: MemberId; msg: DrawMessage }
  | { k: "forget"; member: MemberId }
  | { k: "clear" };

type Channel = Pick<RTCDataChannel, "readyState" | "bufferedAmount" | "close" | "onmessage" | "onclose"> & { send(data: string): void };

/** The "draw" channels to every peer, plus the board they feed. */
export class Draw {
  readonly board = new DrawBoard();
  private readonly channels = new Map<MemberId, Channel>();
  private readonly listeners = new Set<() => void>();
  private readonly eventListeners = new Set<(event: DrawEvent) => void>();
  /** When each friend's last ping was taken in. */
  private readonly lastPing = new Map<MemberId, number>();
  private lastOwnPing = -Infinity;

  constructor(
    private readonly selfId: () => MemberId | null,
    private readonly now: () => number = () => performance.now(),
  ) {}

  channel(member: MemberId, dc: Channel): void {
    if (this.channels.has(member)) {
      dc.close();
      return;
    }
    this.channels.set(member, dc);
    dc.onmessage = (ev) => {
      if (this.channels.get(member) !== dc) return;
      const msg = parseDraw(ev.data);
      if (!msg) return;
      // Each ping reaches the toast, the tone and Streamroom Glass (as a whole ring of strokes), so a
      // peer sending them faster than anyone clicks is cut down here.
      if (msg.t === "ping") {
        const at = this.now();
        if (at - (this.lastPing.get(member) ?? -Infinity) < PING_RECEIVE_GAP_MS) return;
        this.lastPing.set(member, at);
      }
      this.board.apply(member, msg, this.now());
      this.event({ k: "mark", author: member, msg });
      this.changed();
    };
    dc.onclose = () => {
      if (this.channels.get(member) === dc) this.linkClosed(member);
    };
  }

  linkClosed(member: MemberId): void {
    const dc = this.channels.get(member);
    if (dc) {
      dc.onmessage = null;
      dc.onclose = null;
    }
    this.channels.delete(member);
    this.lastPing.delete(member);
    this.board.forget(member);
    this.event({ k: "forget", member });
    this.changed();
  }

  /** Mark something ourselves: shown here at once and sent to everyone. */
  send(msg: DrawMessage): void {
    const self = this.selfId();
    if (self === null) return;
    if (msg.t === "ping") {
      // One gap across every screen, so switching tabs between two quick pings can't make one that
      // only we would see.
      const at = this.now();
      if (at - this.lastOwnPing < PING_EVERY_MS) return;
      this.lastOwnPing = at;
    }
    this.board.apply(self, msg, this.now());
    this.event({ k: "mark", author: self, msg });
    this.changed();
    const data = encodeDraw(msg);
    for (const dc of this.channels.values()) {
      if (dc.readyState !== "open") continue;
      if (msg.t === "move" && dc.bufferedAmount > MOVE_BUFFER_LIMIT) continue;
      try {
        dc.send(data);
      } catch {
        // Closing; onclose cleans up.
      }
    }
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Told about every accepted message and every forget, synchronously, even in a hidden tab. */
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
    for (const member of [...this.channels.keys()]) {
      const dc = this.channels.get(member)!;
      this.linkClosed(member);
      dc.close();
    }
    this.board.clearAll();
    this.event({ k: "clear" });
    this.changed();
  }

  private changed(): void {
    for (const fn of this.listeners) fn();
  }
}
