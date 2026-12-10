// Desktop glass: links our own screen share to Streamroom Glass, a small app on this computer
// (glass/ in this repo) that draws the share's marks on the real desktop and lets us draw there.
// It only connects after the person turns it on, because Chrome and Edge ask permission before a
// page may reach this computer.
//
// Each connection to the app goes through a snapshot first: the tab sends `share` (the app clears),
// then the share's ink as it was at that moment, then whatever changed meanwhile, then `synced`.
// Only then do changes go straight through, and only then does the app offer its pen.
//
// Forwarding happens inside Draw's callback, so it keeps up while this tab is hidden: data channel and
// WebSocket events aren't throttled the way timers and animation frames are.

import { toUnicodeScalars, type MemberId } from "../../shared/protocol.ts";
import { colorFor, type Draw, type DrawEvent, type Gesture, type PointerMessage } from "./draw.ts";
import { type InkOp, isGesture, snapshotOps } from "./ink.ts";

export const GLASS_PORT = 47291;
export const GLASS_VERSION = 2;
/** The close code Streamroom Glass sends a tab whose place another tab took. */
const REPLACED = 4001;
const STORAGE_KEY = "streamroom:glass";
/** The app reads frames up to this size. */
export const MAX_GLASS_FRAME = 8192;
/** How far a share's shape may drift before the app is asked to place it again (matches glass/src/monitor.rs). */
const ASPECT_TOLERANCE = 0.015;
/** A snapshot goes out while less than this is unsent, and pointer moves and leaves wait behind it. */
export const GLASS_BUFFER = 256 * 1024;
/** Changes waiting behind a snapshot past this size start the snapshot over. */
export const GLASS_QUEUE_LIMIT = 1024 * 1024;
/** Past this much unsent data the app has stopped reading: the link restarts. */
const HARD_BUFFER_LIMIT = 1024 * 1024;
const PUMP_MS = 50;
const SIZE_RETRY_MS = 200;
const MAX_SIZE_RETRIES = 40;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 10_000;

export type GlassState =
  | { k: "off" }
  /** On, but we aren't sharing. */
  | { k: "idle" }
  | { k: "connecting" }
  | { k: "missing" }
  | { k: "outdated" }
  | { k: "replaced" }
  /** Sharing a window or tab, or a browser that doesn't say which (`surface` is ""). */
  | { k: "not-monitor"; surface: string }
  /** Placed on `output` and in step with this tab. `pen`: the app's pen is out. */
  | { k: "drawing"; output: string; pen: boolean }
  | { k: "unplaced"; why: "ambiguous" | "no-match"; share: string; outputs: string[] };

type Socket = Pick<WebSocket, "readyState" | "bufferedAmount" | "send" | "close"> & {
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
};

interface Share {
  /** New for every snapshot attempt: the app ignores anything from an older one. */
  gen: number;
  me: MemberId;
  w: number;
  h: number;
}

/** Where this connection is in getting the app in step with the share's ink. */
type Sync =
  | { k: "idle" }
  | { k: "snapshotting"; gen: number; frames: string[]; next: number; queue: string[]; bytes: number; timer: unknown }
  | { k: "synced"; gen: number };

export interface GlassDeps {
  draw: Draw;
  /** Display names, ours included. */
  names(): ReadonlyMap<MemberId, string>;
  connect?(url: string): Socket;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  setTimeout?(fn: () => void, ms: number): unknown;
  clearTimeout?(id: unknown): void;
}

export class Glass {
  private enabled: boolean;
  private socket: Socket | null = null;
  private ready = false;
  private retryTimer: unknown = null;
  private retryMs = RETRY_MIN_MS;
  /** What we share and who we are, as last seen. */
  private key = "";
  private lastScreen: MediaStream | null = null;
  private lastSelfId: MemberId | null = null;
  private sizeTimer: unknown = null;
  private sizeToken: object | null = null;
  private sizeTries = 0;
  private share: Share | null = null;
  private gen = 0;
  private sync: Sync = { k: "idle" };
  /** The app's stroke in progress: its own gesture number, and ours for it (null when refused). */
  private stroke: { g: number; gesture: Gesture | null } | null = null;
  private pen = false;
  /** Friends' pointer frames held back by a backlog: only each one's newest goes out once it clears. */
  private readonly heldPointers = new Map<MemberId, object>();
  private pointerTimer: unknown = null;
  private surface = "";
  private sharing = false;
  private current: GlassState;
  /** Another tab took over, or the app is another version: stay away until the person turns this off and on. */
  private suppressed: "replaced" | "outdated" | null = null;
  private readonly listeners = new Set<(state: GlassState) => void>();

  constructor(private readonly deps: GlassDeps) {
    this.enabled = readEnabled(this.storage());
    this.current = this.enabled ? { k: "idle" } : { k: "off" };
    deps.draw.onEvent((event) => this.forward(event));
  }

  get state(): GlassState {
    return this.current;
  }

  get on(): boolean {
    return this.enabled;
  }

  subscribe(fn: (state: GlassState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    this.suppressed = null;
    this.clearSizeTimer();
    this.sizeTries = 0;
    try {
      this.storage()?.setItem(STORAGE_KEY, on ? "1" : "0");
    } catch {
      // Storage is optional.
    }
    this.disconnect();
    this.retryMs = RETRY_MIN_MS;
    if (on && this.lastScreen && this.lastSelfId) {
      // Re-read track settings in case a 0x0 monitor share acquired dimensions while Glass was off.
      this.update(this.lastScreen, this.lastSelfId);
    }
    this.reconcile();
  }

  /** Try now instead of waiting out the backoff, e.g. when the person comes back to this tab. */
  retry(): void {
    // Only while waiting out the backoff: not in the middle of a connection attempt.
    if (this.current.k !== "missing" || this.retryTimer === null) return;
    this.retryMs = RETRY_MIN_MS;
    this.disconnect();
    this.reconcile();
  }

  /** Put the app's pen out or away, from the "Pen on desktop" button. */
  setPen(on: boolean): void {
    if (this.current.k === "drawing" && this.share && this.sync.k === "synced" && this.sync.gen === this.share.gen) {
      this.sendNow({ t: "pen", gen: this.share.gen, on });
    }
  }

  /** Put the app's pen out, from the "Pen on desktop" button. */
  penOn(): void {
    this.setPen(true);
  }

  /** Call whenever our screen share or member id may have changed. */
  update(screen: MediaStream | null, selfId: MemberId | null): void {
    const sameInput = screen === this.lastScreen && selfId === this.lastSelfId;
    this.lastScreen = screen;
    this.lastSelfId = selfId;
    if (!sameInput) {
      this.clearSizeTimer();
      this.sizeTries = 0;
    }
    const track = screen?.getVideoTracks()[0];
    const settings = (track?.getSettings() ?? {}) as MediaTrackSettings & { displaySurface?: string };
    const surface = settings.displaySurface ?? "";
    const w = Math.round(settings.width ?? 0);
    const h = Math.round(settings.height ?? 0);
    // Whether the size is known yet, so an initial 0x0 monitor report before the first frame isn't
    // cached as not-monitor. A quality change keeps placement unless the shape changes or the
    // app can't place the previous size.
    const sized = w > 0 && h > 0;
    const key = screen && selfId ? `${screen.id}|${selfId}|${surface}|${sized ? "sized" : "unsized"}` : "";
    const share = this.share;
    const resized = share !== null && sized && (w !== share.w || h !== share.h);
    const noMatch = this.current.k === "unplaced" && this.current.why === "no-match";
    const ratio = (a: { w: number; h: number }) => a.w / a.h;
    const needsPlacement = resized && (noMatch || Math.abs(ratio({ w, h }) - ratio(share)) / ratio(share) > ASPECT_TOLERANCE);
    if (key === this.key && !needsPlacement) {
      this.watchSize(track, surface, w, h);
      return;
    }
    this.clearSizeTimer();
    this.key = key;
    if (this.share) this.sendNow({ t: "stop", gen: this.share.gen });
    this.share = null;
    this.idle();
    this.sharing = key !== "";
    this.surface = surface;
    if (this.sharing && surface === "monitor" && w > 0 && h > 0) {
      this.share = { gen: 0, me: selfId!, w, h };
      if (this.ready) this.resync();
    }
    this.reconcile();
    this.watchSize(track, surface, w, h);
  }

  private clearSizeTimer(): void {
    this.sizeToken = null;
    if (this.sizeTimer !== null) (this.deps.clearTimeout ?? clearTimeout)(this.sizeTimer as number);
    this.sizeTimer = null;
  }

  /** Re-checks a live monitor track that initially reported 0x0 until real capture dimensions arrive. */
  private watchSize(track: MediaStreamTrack | undefined, surface: string, w: number, h: number): void {
    if (!this.enabled || !this.sharing || surface !== "monitor" || (w > 0 && h > 0) || track?.readyState === "ended") {
      this.clearSizeTimer();
      return;
    }
    if (this.sizeTimer !== null || this.sizeTries >= MAX_SIZE_RETRIES) return;
    this.sizeTries++;
    const token = {};
    this.sizeToken = token;
    this.sizeTimer = (this.deps.setTimeout ?? setTimeout)(() => {
      if (this.sizeToken !== token) return;
      this.sizeTimer = null;
      this.sizeToken = null;
      if (this.lastScreen && this.lastSelfId) this.update(this.lastScreen, this.lastSelfId);
    }, SIZE_RETRY_MS);
  }

  /**
   * A new snapshot attempt under a new generation: the app clears on `share`, gets the ink as it is
   * now, then the changes queued while that went out, then `synced`.
   */
  private resync(): void {
    const share = this.share;
    if (!share || !this.ready) return;
    this.idle();
    share.gen = ++this.gen;
    this.pen = false;
    this.set({ k: "connecting" });
    const color = colorFor(share.me);
    if (!this.sendNow({ t: "share", gen: share.gen, me: share.me, w: share.w, h: share.h, color })) return;
    const ink = this.deps.draw.ownInk();
    const strokes = ink?.me === share.me ? ink.strokes : [];
    const names = this.deps.names();
    const frame = (a: MemberId, m: InkOp) => JSON.stringify(this.markFrame(share.gen, a, m, names));
    const frames = snapshotOps(strokes, (a, m) => frame(a, m).length <= MAX_GLASS_FRAME).map(({ a, m }) => frame(a, m));
    this.sync = { k: "snapshotting", gen: share.gen, frames, next: 0, queue: [], bytes: 0, timer: null };
    this.pump();
  }

  private pump(): void {
    const sync = this.sync;
    const socket = this.socket;
    if (sync.k !== "snapshotting" || !socket) return;
    sync.timer = null;
    while (sync.next < sync.frames.length || sync.queue.length > 0) {
      if (socket.readyState !== 1) return;
      if (socket.bufferedAmount > HARD_BUFFER_LIMIT) {
        this.disconnect();
        return this.lost(null);
      }
      if (socket.bufferedAmount >= GLASS_BUFFER) {
        sync.timer = (this.deps.setTimeout ?? setTimeout)(() => this.pump(), PUMP_MS);
        return;
      }
      const data = sync.next < sync.frames.length ? sync.frames[sync.next++]! : (() => { const d = sync.queue.shift()!; sync.bytes -= d.length; return d; })();
      try {
        socket.send(data);
      } catch {
        this.disconnect();
        return this.lost(null);
      }
    }
    this.sync = { k: "synced", gen: sync.gen };
    this.sendNow({ t: "synced", gen: sync.gen });
  }

  /** Back to no snapshot: its timer stops, anything it queued is dropped, and any mapped Glass stroke ends. */
  private idle(finalize = true): void {
    if (this.sync.k === "snapshotting" && this.sync.timer !== null) (this.deps.clearTimeout ?? clearTimeout)(this.sync.timer as number);
    const open = finalize ? this.stroke?.gesture ?? null : null;
    this.heldPointers.clear();
    if (this.pointerTimer !== null) (this.deps.clearTimeout ?? clearTimeout)(this.pointerTimer as number);
    this.pointerTimer = null;
    this.sync = { k: "idle" };
    this.stroke = null;
    this.pen = false;
    if (open) this.deps.draw.penUp(open);
  }

  private markFrame(gen: number, a: MemberId, m: object, names = this.deps.names()) {
    return { t: "mark", gen, a, name: toUnicodeScalars(names.get(a) ?? ""), color: colorFor(a), m };
  }

  private forward(event: DrawEvent): void {
    const share = this.share;
    if (!share || !this.ready) return;
    switch (event.k) {
      case "ink": {
        if (event.share !== share.me) return;
        const m = event.m;
        // Only a snapshot carries points, and the tab is the only snapshot source.
        if (m.t === "pts") return;
        if (m.t === "wipe") return this.out({ t: "wipe", gen: share.gen });
        // Down and line move the friend's pointer in the app too: a pointer held from before is stale.
        if (m.t === "down" || m.t === "line") this.heldPointers.delete(event.a);
        const frame = this.markFrame(share.gen, event.a, m);
        return this.out(event.glassG === undefined ? frame : { ...frame, glassG: event.glassG });
      }
      case "mark": {
        const msg: PointerMessage = event.msg;
        if (msg.s !== share.me) return;
        const m = msg.t === "leave" ? { t: "leave" } : { t: msg.t, x: msg.x, y: msg.y };
        const frame = this.markFrame(share.gen, event.author, m);
        return msg.t === "ping" ? this.out(frame) : this.pointer(event.author, frame);
      }
      case "forget":
        this.heldPointers.delete(event.member);
        return this.out({ t: "forget", gen: share.gen, a: event.member });
      case "clear":
        // Draw closes when we leave the call; the share stopping follows through update().
        this.clearSizeTimer();
        this.lastScreen = null;
        this.lastSelfId = null;
        this.sendNow({ t: "stop", gen: share.gen });
        return this.idle(false);
      case "rejected":
        return;
    }
  }

  /** A change for the app: behind the snapshot while one is going out, straight through once synced. */
  private out(msg: object): void {
    const sync = this.sync;
    if (sync.k === "idle") return;
    if (sync.k === "synced") {
      this.sendNow(msg);
      return;
    }
    const data = JSON.stringify(msg);
    sync.queue.push(data);
    sync.bytes += data.length;
    // The app is too slow to catch up this way: take a fresh picture instead.
    if (sync.bytes > GLASS_QUEUE_LIMIT) this.resync();
  }

  /**
   * A friend's pointer moved or left. Only where it is now matters, so behind a backlog it waits, its
   * newest replacing the one before, instead of adding to the backlog; ink and control never wait
   * for it. While a snapshot goes out it's dropped: the app idles the pointer out.
   */
  private pointer(author: MemberId, frame: object): void {
    if (this.sync.k !== "synced") return;
    this.heldPointers.delete(author);
    const socket = this.socket;
    if (socket && socket.bufferedAmount <= GLASS_BUFFER) {
      this.sendNow(frame);
      return;
    }
    this.heldPointers.set(author, frame);
    this.flushPointersLater();
  }

  private flushPointersLater(): void {
    if (this.pointerTimer !== null) return;
    this.pointerTimer = (this.deps.setTimeout ?? setTimeout)(() => {
      this.pointerTimer = null;
      this.flushPointers();
    }, PUMP_MS);
  }

  private flushPointers(): void {
    for (const [author, frame] of this.heldPointers) {
      const socket = this.socket;
      if (this.sync.k !== "synced" || !socket) return this.heldPointers.clear();
      if (socket.bufferedAmount > GLASS_BUFFER) return this.flushPointersLater();
      this.heldPointers.delete(author);
      this.sendNow(frame);
    }
  }

  /** The app's pen drew or erased: it's our own ink on our own share, so it goes where the pen's would. */
  private fromApp(msg: Record<string, unknown>): void {
    const share = this.share;
    const draw = this.deps.draw;
    if (!this.ready || !share || msg.gen !== share.gen || this.sync.k !== "synced" || this.sync.gen !== share.gen || this.current.k !== "drawing") return;
    if (typeof msg.m !== "object" || msg.m === null) return;
    const m = msg.m as Record<string, unknown>;
    const gen = share.gen;
    const socket = this.socket;
    const stillActive = () =>
      this.ready && this.socket === socket && this.share === share && share.gen === gen && this.sync.k === "synced" && this.sync.gen === gen;
    switch (m.t) {
      case "down":
      case "line": {
        if (!isGesture(msg.g) || typeof m.x !== "number" || typeof m.y !== "number" || !Number.isFinite(m.x) || !Number.isFinite(m.y)) return;
        const x = Math.min(1, Math.max(0, m.x));
        const y = Math.min(1, Math.max(0, m.y));
        if (m.t === "line") {
          if (this.stroke?.g === msg.g && this.stroke.gesture) draw.penLine(this.stroke.gesture, x, y);
          return;
        }
        const result = draw.penDown(share.me, x, y, msg.g);
        if (!stillActive()) {
          if (result.ok) draw.penUp(result.gesture);
          return;
        }
        this.stroke = { g: msg.g, gesture: result.ok ? result.gesture : null };
        if (!result.ok) this.out({ t: "inkRejected", gen, g: msg.g });
        return;
      }
      case "up":
        if (!isGesture(msg.g)) return;
        if (this.stroke?.g === msg.g) {
          if (this.stroke.gesture) draw.penUp(this.stroke.gesture);
          this.stroke = null;
        }
        if (stillActive()) this.out({ t: "inkEnd", gen, g: msg.g });
        return;
      case "undo":
        return draw.undo(share.me);
      case "clear":
        return draw.clearMine(share.me);
      case "wipe":
        return draw.wipe();
    }
  }

  /** Connects or disconnects to match what's wanted, and works out the state to show. */
  private reconcile(): void {
    const wanted = this.enabled && this.share !== null;
    if (!wanted) {
      this.disconnect();
      if (!this.enabled) return this.set({ k: "off" });
      if (this.sharing) return this.set({ k: "not-monitor", surface: this.surface });
      return this.set({ k: "idle" });
    }
    if (this.suppressed) return this.set({ k: this.suppressed });
    if (!this.socket && this.retryTimer === null) this.open();
  }

  private open(): void {
    const connect = this.deps.connect ?? ((url: string) => new WebSocket(url) as Socket);
    let socket: Socket;
    try {
      socket = connect(`ws://127.0.0.1:${GLASS_PORT}/`);
    } catch {
      return this.lost(null);
    }
    this.socket = socket;
    this.ready = false;
    if (this.current.k !== "missing") this.set({ k: "connecting" });
    socket.onmessage = (ev) => {
      if (this.socket !== socket || typeof ev.data !== "string") return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof msg !== "object" || msg === null) return;
      if (msg.t === "hello") {
        if (msg.app !== "streamroom-glass" || msg.v !== GLASS_VERSION) {
          this.disconnect();
          this.suppressed = "outdated";
          return this.set({ k: "outdated" });
        }
        this.ready = true;
        this.retryMs = RETRY_MIN_MS;
        if (this.share) this.resync();
        else this.set({ k: "connecting" });
        return;
      }
      if (!this.share || msg.gen !== this.share.gen) return;
      const synced = this.sync.k === "synced" && this.sync.gen === this.share.gen;
      if (msg.t === "status") {
        if (typeof msg.output === "string") {
          if (synced) this.set({ k: "drawing", output: msg.output, pen: this.pen });
        } else if (msg.why === "configuring") {
          // The app is putting its layer back up (a monitor came back, or the compositor redid it).
          this.pen = false;
          this.set({ k: "connecting" });
        } else {
          this.pen = false;
          const why = msg.why === "ambiguous" ? "ambiguous" : "no-match";
          this.set({
            k: "unplaced",
            why,
            share: `${this.share.w}×${this.share.h}`,
            outputs: Array.isArray(msg.outputs)
              ? msg.outputs.filter((o): o is string => typeof o === "string" && glassOutputName(o) !== undefined).slice(0, 32)
              : [],
          });
          if (why === "no-match" && this.lastScreen && this.lastSelfId) this.update(this.lastScreen, this.lastSelfId);
        }
      } else if (msg.t === "pen" && typeof msg.on === "boolean") {
        if (!synced) return;
        this.pen = msg.on;
        if (this.current.k === "drawing") this.set({ ...this.current, pen: msg.on });
      } else if (msg.t === "ink") this.fromApp(msg);
    };
    socket.onclose = (ev) => {
      if (this.socket === socket) this.lost(ev.code);
    };
    socket.onerror = () => {
      // onclose follows.
    };
  }

  private lost(code: number | null): void {
    this.socket = null;
    this.ready = false;
    this.idle();
    if (code === REPLACED) {
      this.suppressed = "replaced";
      return this.set({ k: "replaced" });
    }
    if (!this.enabled || !this.share) return this.reconcile();
    this.set({ k: "missing" });
    const wait = this.retryMs;
    this.retryMs = Math.min(RETRY_MAX_MS, this.retryMs * 2);
    this.retryTimer = (this.deps.setTimeout ?? setTimeout)(() => {
      this.retryTimer = null;
      this.reconcile();
    }, wait);
  }

  private disconnect(): void {
    if (this.retryTimer !== null) (this.deps.clearTimeout ?? clearTimeout)(this.retryTimer as number);
    this.retryTimer = null;
    this.idle();
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    if (socket) {
      socket.onmessage = socket.onclose = socket.onerror = socket.onopen = null;
      try {
        socket.close();
      } catch {
        // Already closing.
      }
    }
  }

  private sendNow(msg: object): boolean {
    const socket = this.socket;
    if (!socket || !this.ready || socket.readyState !== 1) return false;
    if (socket.bufferedAmount > HARD_BUFFER_LIMIT) {
      // The app has stopped reading. Start over; it clears what it drew when we go.
      this.disconnect();
      this.lost(null);
      return false;
    }
    try {
      socket.send(JSON.stringify(msg));
      return true;
    } catch {
      this.disconnect();
      this.lost(null);
      return false;
    }
  }

  private set(state: GlassState): void {
    this.current = state;
    for (const fn of this.listeners) fn(state);
  }

  private storage(): Pick<Storage, "getItem" | "setItem"> | null {
    if (this.deps.storage !== undefined) return this.deps.storage;
    try {
      return localStorage;
    } catch {
      return null;
    }
  }
}

function readEnabled(storage: Pick<Storage, "getItem"> | null): boolean {
  try {
    return storage?.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

const MAX_OUTPUT_NAME = 64;
const OUTPUT_NAME_RE = /^[A-Za-z0-9._-]+$/;
const OUTPUT_ENTRY_RE = /^([A-Za-z0-9._-]+)(?: \d{1,6}[x×]\d{1,6})?$/;

/** Whether `name` is a safe monitor name to interpolate into a `--output` command. */
export function validGlassOutputName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_OUTPUT_NAME && OUTPUT_NAME_RE.test(name);
}

/** Extracts a validated monitor name from a Glass status `outputs` entry, or undefined if invalid. */
export function glassOutputName(entry: string | undefined): string | undefined {
  if (!entry) return undefined;
  const match = OUTPUT_ENTRY_RE.exec(entry);
  if (!match) return undefined;
  const name = match[1]!;
  return name.length <= MAX_OUTPUT_NAME ? name : undefined;
}

/** The command that starts Streamroom Glass for this Streamroom. On Windows it runs the .exe from PowerShell's current folder. */
export function glassCommand(origin: string, output?: string, windows = false): string {
  const app = windows ? ".\\streamroom-glass.exe" : "streamroom-glass";
  const safeOutput = output !== undefined && validGlassOutputName(output) ? output : undefined;
  return `${app} --origin ${origin}${safeOutput ? ` --output ${safeOutput}` : ""}`;
}

/** What a browser says about the system it runs on. */
export interface PlatformHints {
  userAgentData?: { platform?: string };
  platform?: string;
  userAgent?: string;
}

/** Whether this browser runs on Windows, from the most direct hint it gives. */
export function onWindows(nav: PlatformHints | undefined = globalThis.navigator): boolean {
  const platform = nav?.userAgentData?.platform || nav?.platform;
  if (platform) return /^win/i.test(platform);
  return /\bWindows\b/.test(nav?.userAgent ?? "");
}
