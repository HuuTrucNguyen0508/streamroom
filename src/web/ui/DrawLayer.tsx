import { useEffect, useRef } from "preact/hooks";
import type { MemberId } from "../../shared/protocol.ts";
import { PING_FADE_MS, PING_MS, colorFor, contentRect, type Draw, type Gesture, type Scene } from "../rtc/draw.ts";

/** Pointer moves go out at most this often. */
const MOVE_EVERY_MS = 33;
/** Pen line points go out at most this often (matching Glass), keeping high-refresh mice under INK_RATE. */
export const LINE_EVERY_MS = 8;
/** Pen points closer than this (fraction of the picture) to the last one are skipped. */
export const MIN_STEP = 0.0015;
/** A ping's ring grows to full size over this long. */
const PING_GROW_MS = 450;
/** A fainter echo rolls out from the ring this often, as long as it can finish before the ping is gone. */
const PING_ECHO_MS = 900;
/** A click this soon after the window comes to the front was to bring it there, not to ping. */
const FOCUS_CLICK_MS = 300;
/** A press that moves further than this (CSS pixels) before letting go is a drag, not a ping. */
const PING_SLOP_PX = 6;
/** A finger wobbles more than a mouse while tapping. */
const PING_SLOP_TOUCH_PX = 12;
const NAME_FONT = '600 12px "Bricolage Grotesque Variable", system-ui, sans-serif';

interface Props {
  draw: Draw;
  /** The member whose share is on stage (our own id for our own share). */
  share: MemberId;
  selfId: MemberId | null;
  video: { readonly current: HTMLVideoElement | null };
  names: ReadonlyMap<MemberId, string>;
  /** Our pointer and pen go out only while this is on; everyone else's marks always show. */
  active: boolean;
  onExit(): void;
  /** We pinged this share, by clicking the picture with the pen put down. */
  onPing(): void;
}

export function DrawLayer({ draw, share, selfId, video, names, active, onExit, onPing }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const namesRef = useRef(names);
  namesRef.current = names;
  const selfRef = useRef(selfId);
  selfRef.current = selfId;
  const onPingRef = useRef(onPing);
  onPingRef.current = onPing;

  // Paint whenever the board changes, and keep painting only while a pointer or ping is still on its way out.
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    let frame = 0;
    const paint = () => {
      frame = 0;
      const scene = draw.scene(share, performance.now());
      const dpr = window.devicePixelRatio || 1;
      const w = Math.round(canvas.clientWidth * dpr);
      const h = Math.round(canvas.clientHeight * dpr);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.clearRect(0, 0, w, h);
      const v = video.current;
      const rect = contentRect(w, h, v?.videoWidth ?? 0, v?.videoHeight ?? 0);
      paintMarks(ctx, scene, (x, y) => [rect.x + x * rect.w, rect.y + y * rect.h], dpr, namesRef.current, selfRef.current);
      if (scene.live) frame = requestAnimationFrame(paint);
    };
    const wake = () => {
      if (!frame) frame = requestAnimationFrame(paint);
    };
    const unsubscribe = draw.subscribe(wake);
    const resize = new ResizeObserver(wake);
    resize.observe(canvas);
    const v = video.current;
    v?.addEventListener("resize", wake);
    wake();
    return () => {
      unsubscribe();
      resize.disconnect();
      v?.removeEventListener("resize", wake);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [draw, share, video]);

  // Our pointer and pen.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !active) return;
    /** Our stroke in progress, paced at LINE_EVERY_MS with the last held point flushed on up. */
    const pen = new PenPacer({
      onLine: (g, x, y) => draw.penLine(g, x, y),
      onUp: (g) => draw.penUp(g),
    });
    let inside = false;
    let lastMoveAt = 0;
    let pendingMove: ReturnType<typeof setTimeout> | null = null;

    const locate = (ev: PointerEvent, clampToPicture: boolean) => locateOn(canvas, video.current, ev, clampToPicture);
    const cancelMove = () => {
      if (pendingMove) clearTimeout(pendingMove);
      pendingMove = null;
    };
    /** A stroke always ends with "up" (flushing any held final point), so it never hangs open for everyone. */
    const endStroke = () => pen.end();
    const leave = () => {
      cancelMove();
      endStroke();
      if (inside) draw.send({ t: "leave", s: share });
      inside = false;
    };

    const onDown = (ev: PointerEvent) => {
      if (ev.button !== 0) return;
      const p = locate(ev, false);
      if (!p) return;
      ev.preventDefault();
      cancelMove();
      endStroke();
      inside = true;
      // Refused (the ink is full) or not reachable (reconnecting): the controls say which, and nothing is drawn.
      const res = draw.penDown(share, p.x, p.y);
      if (!res.ok) return;
      canvas.setPointerCapture(ev.pointerId);
      pen.start(res.gesture, p.x, p.y);
    };
    const onMove = (ev: PointerEvent) => {
      if (pen.active) {
        const p = locate(ev, true);
        if (!p) return;
        pen.move(p.x, p.y);
        return;
      }
      const p = locate(ev, false);
      if (!p) {
        if (inside) leave();
        return;
      }
      inside = true;
      const send = () => {
        pendingMove = null;
        lastMoveAt = performance.now();
        draw.send({ t: "move", s: share, ...p });
      };
      cancelMove();
      const wait = MOVE_EVERY_MS - (performance.now() - lastMoveAt);
      if (wait <= 0) send();
      else pendingMove = setTimeout(send, wait);
    };
    const onUp = (ev: PointerEvent) => {
      if (!pen.active) return;
      if (canvas.hasPointerCapture(ev.pointerId)) canvas.releasePointerCapture(ev.pointerId);
      endStroke();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || ev.isComposing || ev.keyCode === 229) return;
      // An open picture closes on this Escape through its dialog, which doesn't mark the key handled.
      if (document.querySelector("dialog[open]")) return;
      // Wait until every handler has seen the key: an open chat or menu takes this Escape and marks
      // it handled, whichever listener happens to run first. The next Escape puts the pen down.
      setTimeout(() => { if (!ev.defaultPrevented) onExit(); });
    };

    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointercancel", endStroke);
    canvas.addEventListener("lostpointercapture", endStroke);
    canvas.addEventListener("pointerleave", leave);
    window.addEventListener("keydown", onKey);
    return () => {
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointercancel", endStroke);
      canvas.removeEventListener("lostpointercapture", endStroke);
      canvas.removeEventListener("pointerleave", leave);
      window.removeEventListener("keydown", onKey);
      leave();
    };
  }, [draw, share, video, active, onExit]);

  // With the pen put down, a click on the picture pings that spot for everyone.
  useEffect(() => {
    const canvas = canvasRef.current;
    const frame = canvas?.parentElement;
    if (!canvas || !frame || active) return;
    let focusedAt = -Infinity;
    /** Where the press began, or null when it began somewhere a click shouldn't ping. */
    let press: { x: number; y: number; slop: number } | null = null;
    // Some systems deliver the press before the window's focus event: drop a press already under way.
    const focused = () => { focusedAt = performance.now(); press = null; };
    const visible = () => { if (!document.hidden) focused(); };
    const onDown = (ev: PointerEvent) => {
      // A click that brings the window forward, or that only takes focus away from a text field
      // (to type M again, say), isn't meant for everyone. A slider keeps focus too, but isn't typing.
      const el = document.activeElement;
      const typing = el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !["range", "checkbox", "radio", "button", "file"].includes(el.type));
      press = performance.now() - focusedAt < FOCUS_CLICK_MS || typing ? null : { x: ev.clientX, y: ev.clientY, slop: ev.pointerType === "touch" ? PING_SLOP_TOUCH_PX : PING_SLOP_PX };
    };
    // Once a press wanders, it's a drag even if it comes back to where it began.
    const onMove = (ev: PointerEvent) => {
      if (press && Math.hypot(ev.clientX - press.x, ev.clientY - press.y) > press.slop) press = null;
    };
    const onCancel = () => { press = null; };
    const onClick = (ev: MouseEvent) => {
      const start = press;
      press = null;
      // The picture only: not the caption, its buttons, or a note over the share.
      if (ev.button !== 0 || !start || !(ev.target instanceof HTMLVideoElement || ev.target === canvas)) return;
      // Until the first frame shows, the whole box would count as the picture.
      const v = video.current;
      if (!v || v.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
      const p = locateOn(canvas, v, ev, false);
      if (!p) return;
      draw.send({ t: "ping", s: share, ...p });
      onPingRef.current();
    };
    window.addEventListener("focus", focused);
    document.addEventListener("visibilitychange", visible);
    frame.addEventListener("pointerdown", onDown);
    frame.addEventListener("pointermove", onMove);
    frame.addEventListener("pointercancel", onCancel);
    // Moves outside the stage go unseen, so a press that leaves it is a drag whatever happens next.
    frame.addEventListener("pointerleave", onCancel);
    frame.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("focus", focused);
      document.removeEventListener("visibilitychange", visible);
      frame.removeEventListener("pointerdown", onDown);
      frame.removeEventListener("pointermove", onMove);
      frame.removeEventListener("pointercancel", onCancel);
      frame.removeEventListener("pointerleave", onCancel);
      frame.removeEventListener("click", onClick);
    };
  }, [draw, share, video, active]);

  return <canvas ref={canvasRef} class={active ? "draw-layer is-active" : "draw-layer"} data-testid="draw-layer" aria-hidden="true" />;
}

export interface PenPacerDeps {
  onLine(gesture: Gesture, x: number, y: number): void;
  onUp(gesture: Gesture): void;
  now?(): number;
  setTimeout?(fn: () => void, ms: number): unknown;
  clearTimeout?(id: unknown): void;
}

/** Paces pen `line` sends at LINE_EVERY_MS, skips sub-MIN_STEP jitter, and flushes the last held point on end. */
export class PenPacer {
  private gesture: Gesture | null = null;
  private lastSent: { x: number; y: number } | null = null;
  private lastAt = 0;
  private held: { x: number; y: number } | null = null;
  private timer: unknown = null;

  constructor(private readonly deps: PenPacerDeps) {}

  get active(): boolean {
    return this.gesture !== null;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : performance.now();
  }

  start(gesture: Gesture, x: number, y: number): void {
    this.end();
    this.gesture = gesture;
    this.lastSent = { x, y };
    this.lastAt = this.now();
    this.held = null;
  }

  move(x: number, y: number): void {
    if (!this.gesture) return;
    const now = this.now();
    const wait = LINE_EVERY_MS - (now - this.lastAt);
    if (wait <= 0) {
      this.clearTimer();
      this.held = null;
      this.emit(x, y, now);
    } else {
      this.held = { x, y };
      if (this.timer === null) {
        this.timer = (this.deps.setTimeout ?? setTimeout)(() => {
          this.timer = null;
          this.flush();
        }, wait);
      }
    }
  }

  end(): void {
    this.clearTimer();
    this.flush();
    if (this.gesture) this.deps.onUp(this.gesture);
    this.gesture = null;
    this.lastSent = null;
    this.held = null;
  }

  private flush(): void {
    if (!this.gesture || !this.held) return;
    const { x, y } = this.held;
    this.held = null;
    this.emit(x, y, this.now());
  }

  private emit(x: number, y: number, now: number): void {
    if (!this.gesture) return;
    if (this.lastSent && Math.hypot(x - this.lastSent.x, y - this.lastSent.y) < MIN_STEP) return;
    this.lastSent = { x, y };
    this.lastAt = now;
    this.deps.onLine(this.gesture, x, y);
  }

  private clearTimer(): void {
    if (this.timer !== null) (this.deps.clearTimeout ?? clearTimeout)(this.timer as number);
    this.timer = null;
  }
}

/** The pointer as a fraction of the picture, or null over the letterbox bars. */
function locateOn(canvas: HTMLCanvasElement, v: HTMLVideoElement | null, ev: MouseEvent, clampToPicture: boolean): { x: number; y: number } | null {
  const box = canvas.getBoundingClientRect();
  const rect = contentRect(box.width, box.height, v?.videoWidth ?? 0, v?.videoHeight ?? 0);
  if (rect.w <= 0 || rect.h <= 0) return null;
  const x = (ev.clientX - box.left - rect.x) / rect.w;
  const y = (ev.clientY - box.top - rect.y) / rect.h;
  if (!clampToPicture && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
  return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
}

const reducedMotion = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;

/**
 * Everyone's marks on one share. `at` turns picture fractions into canvas pixels, and `scale` is
 * canvas pixels per CSS pixel. Our own pointer is left out: on screen it's the real mouse cursor.
 */
export function paintMarks(
  ctx: CanvasRenderingContext2D,
  scene: Scene,
  at: (x: number, y: number) => readonly [number, number],
  scale: number,
  names: ReadonlyMap<MemberId, string>,
  selfId: MemberId | null,
): void {
  const reduce = reducedMotion?.matches ?? false;
  for (const stroke of scene.strokes) paintStroke(ctx, stroke.points, colorFor(stroke.author), scale, at);
  for (const ping of scene.pings) {
    const [px, py] = at(ping.x, ping.y);
    paintPing(ctx, px, py, ping.age, colorFor(ping.author), names.get(ping.author) ?? "", scale, reduce);
  }
  for (const pointer of scene.pointers) {
    if (pointer.author === selfId) continue;
    const [px, py] = at(pointer.x, pointer.y);
    paintPointer(ctx, px, py, colorFor(pointer.author), names.get(pointer.author) ?? "", scale);
  }
}

function paintStroke(
  ctx: CanvasRenderingContext2D,
  points: readonly number[],
  color: string,
  dpr: number,
  at: (x: number, y: number) => readonly [number, number],
): void {
  if (points.length < 2) return;
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  const [x0, y0] = at(points[0]!, points[1]!);
  ctx.moveTo(x0, y0);
  // A lone point still shows as a dot.
  if (points.length === 2) ctx.lineTo(x0 + 0.01, y0);
  for (let i = 2; i + 1 < points.length; i += 2) {
    const [x, y] = at(points[i]!, points[i + 1]!);
    ctx.lineTo(x, y);
  }
  // A dark edge keeps light colors readable on bright screens.
  ctx.strokeStyle = "rgb(10 9 20 / 0.55)";
  ctx.lineWidth = 6 * dpr;
  ctx.stroke();
  ctx.strokeStyle = color;
  ctx.lineWidth = 3.5 * dpr;
  ctx.stroke();
  ctx.restore();
}

function paintPointer(ctx: CanvasRenderingContext2D, x: number, y: number, color: string, name: string, dpr: number): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(dpr, dpr);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 17);
  ctx.lineTo(4.5, 13);
  ctx.lineTo(7.5, 19.5);
  ctx.lineTo(10.5, 18.2);
  ctx.lineTo(7.6, 11.8);
  ctx.lineTo(13, 11.8);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.strokeStyle = "rgb(10 9 20 / 0.85)";
  ctx.lineWidth = 1.5;
  ctx.lineJoin = "round";
  ctx.fill();
  ctx.stroke();
  if (name) paintName(ctx, name, color, 14, 16);
  ctx.restore();
}

/** A name pill with its top-left corner at (x, y), in CSS pixels. */
function paintName(ctx: CanvasRenderingContext2D, name: string, color: string, x: number, y: number): void {
  ctx.font = NAME_FONT;
  const tw = ctx.measureText(name).width;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(x, y, tw + 14, 20, 10);
  ctx.fill();
  ctx.fillStyle = "#15132a";
  ctx.textBaseline = "middle";
  ctx.fillText(name, x + 7, y + 10.5);
}

/**
 * A ping: a ring that springs open around a dot, with fainter echoes rolling outward until the whole
 * mark fades. Under reduced motion the ring is drawn at full size from the start, with no echoes.
 */
function paintPing(ctx: CanvasRenderingContext2D, x: number, y: number, age: number, color: string, name: string, scale: number, reduce: boolean): void {
  const t = Math.min(1, age / PING_GROW_MS);
  const grow = reduce ? 1 : 1 - (1 - t) ** 3;
  const alpha = Math.max(0, Math.min(1, (PING_MS - age) / PING_FADE_MS));
  const r = 6 + 12 * grow;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  ctx.globalAlpha = alpha;
  const ring = (radius: number, width: number) => {
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, 2 * Math.PI);
    // A dark edge keeps light colors readable on bright screens, as with strokes.
    ctx.strokeStyle = "rgb(10 9 20 / 0.55)";
    ctx.lineWidth = width + 2.5;
    ctx.stroke();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  };
  // An echo starts only if it can finish before the ping is gone, so none is cut off mid-roll.
  if (!reduce && age - (age % PING_ECHO_MS) + PING_ECHO_MS <= PING_MS) {
    const echo = (age % PING_ECHO_MS) / PING_ECHO_MS;
    ctx.globalAlpha = alpha * (1 - echo) * 0.7;
    ring(r + 22 * echo, 2);
    ctx.globalAlpha = alpha;
  }
  ring(r, 3.5);
  ctx.beginPath();
  ctx.arc(0, 0, 3.5, 0, 2 * Math.PI);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.strokeStyle = "rgb(10 9 20 / 0.85)";
  ctx.lineWidth = 1.5;
  ctx.stroke();
  if (name) {
    // The name goes on the left where the right edge would cut it off.
    ctx.font = NAME_FONT;
    const pill = ctx.measureText(name).width + 14;
    const left = x + (24 + pill) * scale > ctx.canvas.width;
    paintName(ctx, name, color, left ? -24 - pill : 24, -10);
  }
  ctx.restore();
}
