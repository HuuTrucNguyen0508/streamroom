import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Voice } from "../src/web/rtc/denoise.ts";

// No AudioContext here, so Voice takes its plain path: the raw mic is sent as is.
function fakeTrack(readyState: "live" | "ended" = "live") {
  const listeners = new Set<() => void>();
  return {
    kind: "audio",
    label: "Headset",
    enabled: true,
    readyState,
    contentHint: "",
    stopped: false,
    stop() { this.stopped = true; },
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    /** The browser ending it: unplugged. */
    end() { this.readyState = "ended"; for (const fn of [...listeners]) fn(); },
  };
}
function fakeStream(track: ReturnType<typeof fakeTrack>) {
  const copy = fakeTrack();
  return {
    copy,
    getTracks: () => [track],
    getAudioTracks: () => [track],
    clone: () => ({ getTracks: () => [copy], getAudioTracks: () => [copy] }),
  } as unknown as MediaStream & { copy: ReturnType<typeof fakeTrack> };
}

describe("Voice", () => {
  beforeEach(() => vi.spyOn(console, "warn").mockImplementation(() => undefined));
  afterEach(() => vi.restoreAllMocks());

  it("keeps a separate monitor copy, so muting the sent track doesn't silence it, and stops it on dispose", () => {
    const track = fakeTrack();
    const raw = fakeStream(track);
    const voice = new Voice(raw);
    expect(voice.stream).toBe(raw);
    expect(voice.monitor.getAudioTracks()[0]).toBe(raw.copy);
    voice.dispose();
    expect(raw.copy.stopped).toBe(true);
    expect(track.stopped).toBe(true);
  });

  it("reports an unplug once", async () => {
    const track = fakeTrack();
    const voice = new Voice(fakeStream(track));
    const ended = vi.fn();
    voice.watchEnded(ended);
    track.end();
    track.end();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("reports an unplug that happened before anyone watched", async () => {
    const track = fakeTrack();
    const voice = new Voice(fakeStream(track));
    track.end();
    const ended = vi.fn();
    voice.watchEnded(ended);
    await Promise.resolve();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("reports a mic that was already gone when it was handed over", async () => {
    const voice = new Voice(fakeStream(fakeTrack("ended")));
    const ended = vi.fn();
    voice.watchEnded(ended);
    await Promise.resolve();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("stays quiet about its own dispose", async () => {
    const track = fakeTrack();
    const voice = new Voice(fakeStream(track));
    const ended = vi.fn();
    voice.watchEnded(ended);
    voice.dispose();
    track.end();
    await Promise.resolve();
    expect(ended).not.toHaveBeenCalled();
  });
});
