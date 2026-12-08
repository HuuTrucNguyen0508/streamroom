// Ink: the strokes on one shared screen, kept as the share owner's ordered log.
// The owner's tab admits each author's ops through `InkBoard.apply` and broadcasts what it accepted;
// every viewer applies the same broadcasts with the same function, so every copy matches the owner's.
// Coordinates are fractions (0–1) of the shared picture.

import type { MemberId } from "../../shared/protocol.ts";

/** One change to a share's ink. `pts` only comes in a snapshot: `n: 1` starts a new stroke. */
export type InkOp =
  | { t: "down"; g: number; x: number; y: number }
  | { t: "line"; g: number; x: number; y: number }
  | { t: "up"; g: number }
  | { t: "undo" }
  | { t: "clear" }
  | { t: "wipe" }
  | { t: "pts"; g: number; n?: 1; p: number[] };

export const MAX_AUTHOR_STROKES = 200;
export const MAX_AUTHOR_POINTS = 10_000;
export const MAX_STROKE_POINTS = 4000;
/** Every author together, present and departed. */
export const MAX_BOARD_POINTS = 50_000;
/** A snapshot sends at most this many points per frame. */
export const SNAPSHOT_POINTS = 250;

export interface InkStroke {
  readonly a: MemberId;
  readonly g: number;
  /** Flat x, y pairs. */
  readonly points: number[];
  open: boolean;
}

/** `rejected`: a stroke refused for want of room, which its author is told about. */
export type InkResult = "applied" | "ignored" | "rejected";

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
export const round4 = (v: number) => Math.round(clamp01(v) * 10_000) / 10_000;

export class InkBoard {
  /** In the order their first point was taken. */
  private list: InkStroke[] = [];
  private points = 0;
  /** Highest admitted gesture id per author on this board, so repeats cannot alias stored ink. */
  private readonly maxG = new Map<MemberId, number>();

  get strokes(): readonly InkStroke[] {
    return this.list;
  }

  get empty(): boolean {
    return this.list.length === 0;
  }

  /** How many strokes and points `a` holds on this board, plus the whole board's point count. */
  usage(a: MemberId): { strokes: number; points: number; boardPoints: number } {
    let strokes = 0;
    let points = 0;
    for (const s of this.list) {
      if (s.a !== a) continue;
      strokes++;
      points += s.points.length / 2;
    }
    return { strokes, points, boardPoints: this.points };
  }

  /** The author's newest stroke, open or not. */
  last(a: MemberId): InkStroke | null {
    for (let i = this.list.length - 1; i >= 0; i--) if (this.list[i]!.a === a) return this.list[i]!;
    return null;
  }

  open(a: MemberId): InkStroke | null {
    const last = this.last(a);
    return last?.open ? last : null;
  }

  has(a: MemberId): boolean {
    return this.last(a) !== null;
  }

  apply(a: MemberId, op: InkOp): InkResult {
    switch (op.t) {
      case "down":
        return this.start(a, op.g, [op.x, op.y]);
      case "pts":
        if (op.n === 1) return this.start(a, op.g, op.p);
        return this.extend(a, op.g, op.p);
      case "line":
        return this.extend(a, op.g, [op.x, op.y]);
      case "up": {
        const open = this.open(a);
        if (!open || open.g !== op.g) return "ignored";
        open.open = false;
        return "applied";
      }
      case "undo": {
        const last = this.last(a);
        if (!last) return "ignored";
        this.remove((s) => s === last);
        return "applied";
      }
      case "clear":
        return this.remove((s) => s.a === a) ? "applied" : "ignored";
      case "wipe":
        return this.remove(() => true) ? "applied" : "ignored";
    }
  }

  private start(a: MemberId, g: number, p: readonly number[]): InkResult {
    if (g <= (this.maxG.get(a) ?? 0)) return "ignored";
    const { strokes, points } = this.usage(a);
    if (strokes >= MAX_AUTHOR_STROKES || points >= MAX_AUTHOR_POINTS || this.points >= MAX_BOARD_POINTS) return "rejected";
    const open = this.open(a);
    if (open) open.open = false;
    // Cap tracked stroke-less authors so a malicious owner cannot grow maxG without bound.
    if (!this.maxG.has(a) && this.maxG.size >= 256) {
      for (const old of this.maxG.keys()) {
        if (!this.has(old)) {
          this.maxG.delete(old);
          if (this.maxG.size < 256) break;
        }
      }
    }
    this.maxG.set(a, g);
    const stroke: InkStroke = { a, g, points: [], open: true };
    this.list.push(stroke);
    this.add(stroke, p, points);
    return "applied";
  }

  private extend(a: MemberId, g: number, p: readonly number[]): InkResult {
    const open = this.open(a);
    if (!open || open.g !== g) return "ignored";
    let points = 0;
    for (const s of this.list) if (s.a === a) points += s.points.length / 2;
    return this.add(open, p, points) > 0 ? "applied" : "ignored";
  }

  /** Appends what fits in the stroke's, author's and board's room. */
  private add(stroke: InkStroke, p: readonly number[], authorPoints: number): number {
    const room = Math.min(MAX_STROKE_POINTS - stroke.points.length / 2, MAX_AUTHOR_POINTS - authorPoints, MAX_BOARD_POINTS - this.points);
    const n = Math.max(0, Math.min(room, Math.floor(p.length / 2)));
    for (let i = 0; i < n * 2; i++) stroke.points.push(round4(p[i]!));
    this.points += n;
    return n;
  }

  private remove(gone: (s: InkStroke) => boolean): boolean {
    const before = this.list.length;
    this.list = this.list.filter((s) => {
      if (!gone(s)) return true;
      this.points -= s.points.length / 2;
      return false;
    });
    return this.list.length !== before;
  }
}

/**
 * The board as ops that rebuild it, in its order: each stroke as `pts n:1` and more `pts`, then
 * `up` unless it's still being drawn. `fits` says whether one encoded frame is small enough.
 */
export function snapshotOps(strokes: readonly InkStroke[], fits: (a: MemberId, m: InkOp) => boolean): { a: MemberId; m: InkOp }[] {
  const out: { a: MemberId; m: InkOp }[] = [];
  for (const s of strokes) {
    let first = true;
    let i = 0;
    while (i < s.points.length || first) {
      let n = Math.min(SNAPSHOT_POINTS, (s.points.length - i) / 2);
      let m: InkOp;
      for (;;) {
        const p = s.points.slice(i, i + n * 2);
        m = first ? { t: "pts", g: s.g, n: 1, p } : { t: "pts", g: s.g, p };
        if (n <= 1 || fits(s.a, m)) break;
        n = Math.ceil(n / 2);
      }
      out.push({ a: s.a, m });
      i += n * 2;
      first = false;
    }
    if (!s.open) out.push({ a: s.a, m: { t: "up", g: s.g } });
  }
  return out;
}

export function isGesture(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}

function coord(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? clamp01(v) : null;
}

/** An op from the wire, or null. `pts` is taken only when `snapshot` says it may be. */
export function parseInkOp(v: unknown, snapshot: boolean): InkOp | null {
  if (typeof v !== "object" || v === null) return null;
  const m = v as Record<string, unknown>;
  switch (m.t) {
    case "down":
    case "line": {
      const x = coord(m.x);
      const y = coord(m.y);
      if (!isGesture(m.g) || x === null || y === null) return null;
      return { t: m.t, g: m.g, x, y };
    }
    case "up":
      return isGesture(m.g) ? { t: "up", g: m.g } : null;
    case "undo":
    case "clear":
    case "wipe":
      return { t: m.t };
    case "pts": {
      if (!snapshot || !isGesture(m.g) || !Array.isArray(m.p) || m.p.length < 2 || m.p.length % 2 !== 0 || m.p.length > SNAPSHOT_POINTS * 2) return null;
      if (m.n !== undefined && m.n !== 1) return null;
      const p: number[] = [];
      for (const raw of m.p) {
        const c = coord(raw);
        if (c === null) return null;
        p.push(c);
      }
      return m.n === 1 ? { t: "pts", g: m.g, n: 1, p } : { t: "pts", g: m.g, p };
    }
    default:
      return null;
  }
}

/** Rounds an op's coordinates for the wire. */
export function wireOp(m: InkOp): InkOp {
  if (m.t === "down" || m.t === "line") return { ...m, x: round4(m.x), y: round4(m.y) };
  if (m.t === "pts") return { ...m, p: m.p.map(round4) };
  return m;
}
