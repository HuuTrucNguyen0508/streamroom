// Remote audio playback (one <audio> element per remote stream, so the browser's echo canceller
// sees it) and level meters for speaking indicators.

export interface Meter {
  /** 0..1, roughly perceptual (-60 dBFS .. 0 dBFS), smoothed for a per-frame speaking ring. */
  level(): number;
  /** The same scale without smoothing: what the mic hears right now. */
  instant(): number;
  dispose(): void;
}

export class AudioEngine {
  readonly ctx = new AudioContext({ latencyHint: "interactive" });
  private readonly players = new Map<string, HTMLAudioElement>();
  /** Output device for every player; "" is the system default. */
  private sinkId = "";
  /** Players already playing; the rest are routed when they start (see play). */
  private readonly routable = new WeakSet<HTMLAudioElement>();
  /** Deafened: every player is muted, keeping its volume for later. */
  private deafened = false;
  /** Players the browser wouldn't start without a tap (phones, or a tab opened in the background). */
  private readonly blocked = new Set<HTMLAudioElement>();

  /** `onBlocked` hears when the call goes silent for want of a tap, and when it plays again. */
  constructor(private readonly onBlocked: () => void = () => undefined) {
    document.addEventListener("visibilitychange", this.revive);
  }

  /**
   * A phone can pause the call's players while it's in the background, without any play() to reject.
   * Coming back to the tab starts them again; one the browser refuses waits for a tap (see unblock).
   */
  private readonly revive = () => {
    if (document.visibilityState !== "visible") return;
    this.resume();
    for (const [key, el] of this.players) if (el.paused) this.start(key, el);
  };

  /** Some friends can't be heard until the user taps something (see unblock). */
  get isBlocked(): boolean {
    return this.blocked.size > 0;
  }

  resume(): void {
    // Safari leaves the context "interrupted" after a call or a trip to the background.
    const state: string = this.ctx.state;
    if (state === "suspended" || state === "interrupted") void this.ctx.resume().catch(() => undefined);
  }

  /** Must run in a user gesture: starts every player the browser held back, and the room tones. */
  unblock(): void {
    this.resume();
    for (const [key, el] of this.players) if (this.blocked.has(el) || el.paused) this.start(key, el);
  }

  /**
   * Start a player. Route it only once it plays: a sink set on an element before its stream loads is
   * reported as applied while the call plays on the system default (FxSound), and setting the same id
   * again does nothing, so a friend who rejoined was heard through the default output.
   */
  private start(key: string, el: HTMLAudioElement): void {
    void el.play().then(() => this.started(key, el), (err: unknown) => {
      if (this.players.get(key) !== el) return;
      // Anything else (a newer play() or load cut this one short) isn't a refusal: "playing" fires
      // when it does start, and that's when it's routed.
      if (err instanceof DOMException && err.name === "NotAllowedError") this.setBlocked(el, true);
    });
  }

  /** play() resolves without a new "playing" event when the player was already going, so both end here. */
  private started(key: string, el: HTMLAudioElement): void {
    if (this.players.get(key) !== el) return;
    this.setBlocked(el, false);
    if (this.routable.has(el)) return;
    this.routable.add(el);
    if (this.sinkId) void applySink(el, this.sinkId).catch(() => undefined); // Gone device: system default.
  }

  private setBlocked(el: HTMLAudioElement, blocked: boolean): void {
    if (blocked === this.blocked.has(el)) return;
    if (blocked) this.blocked.add(el);
    else this.blocked.delete(el);
    this.onBlocked();
  }

  meter(stream: MediaStream): Meter {
    const source = this.ctx.createMediaStreamSource(stream);
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.2;
    source.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    let smoothed = 0;
    const instant = () => {
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      const db = 20 * Math.log10(Math.sqrt(sum / buf.length) || 1e-8);
      return Math.min(1, Math.max(0, (db + 60) / 60));
    };
    return {
      instant,
      level() {
        const target = instant();
        // Fast attack, slow release reads as "speaking" without flicker.
        smoothed = target > smoothed ? target : smoothed * 0.88 + target * 0.12;
        return smoothed;
      },
      dispose() {
        source.disconnect();
        analyser.disconnect();
      },
    };
  }

  /** Start (or keep) playing a remote stream. */
  play(key: string, stream: MediaStream, volume: number): void {
    const existing = this.players.get(key);
    if (existing) {
      existing.volume = volume;
      return;
    }
    const el = new Audio();
    el.autoplay = true;
    el.srcObject = stream;
    el.volume = volume;
    el.muted = this.deafened;
    this.players.set(key, el);
    el.addEventListener("playing", () => this.started(key, el));
    this.start(key, el);
  }

  /** Play the call on this output device ("" = system default). Rejects if the device can't be used. */
  async setSink(sinkId: string): Promise<void> {
    const previous = this.sinkId;
    this.sinkId = sinkId; // A player that starts meanwhile goes here too.
    const players = [...this.players.values()].filter((el) => this.routable.has(el));
    try {
      await Promise.all(players.map((el) => applySink(el, sinkId)));
    } catch (err) {
      this.sinkId = previous;
      throw err;
    }
  }

  /** Silence everything the call plays, room tones included, without touching any volume. */
  setDeafened(deafened: boolean): void {
    this.deafened = deafened;
    for (const el of this.players.values()) el.muted = deafened;
    // Undeafening is a tap or a key press: the moment to start anything the browser held back meanwhile.
    if (!deafened) this.unblock();
  }

  setVolume(keyPrefix: string, volume: number): void {
    for (const [key, el] of this.players) if (key.startsWith(keyPrefix)) el.volume = volume;
  }

  stop(keyPrefix: string): void {
    for (const [key, el] of this.players) {
      if (!key.startsWith(keyPrefix)) continue;
      el.pause();
      el.srcObject = null;
      this.players.delete(key);
      this.setBlocked(el, false);
    }
  }

  close(): void {
    document.removeEventListener("visibilitychange", this.revive);
    this.stop("");
    void this.ctx.close().catch(() => undefined);
  }
}

async function applySink(el: HTMLAudioElement, sinkId: string): Promise<void> {
  const media = el as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
  if (typeof media.setSinkId === "function") await media.setSinkId(sinkId);
}
