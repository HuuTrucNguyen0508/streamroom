import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findSavedMic, saveMic, savedMic } from "../src/web/rtc/media.ts";

const devices = [
  { deviceId: "default", label: "Default - Headset" },
  { deviceId: "n3w1d", label: "Headset" },
  { deviceId: "cam", label: "Webcam mic" },
];

describe("saved mic", () => {
  let store: Map<string, string>;
  beforeEach(() => {
    store = new Map();
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("round-trips through storage, and ignores junk", () => {
    expect(savedMic()).toBe(null);
    saveMic({ id: "cam", label: "Webcam mic" });
    expect(savedMic()).toEqual({ id: "cam", label: "Webcam mic" });
    store.set("streamroom:mic", "not json");
    expect(savedMic()).toBe(null);
    store.set("streamroom:mic", JSON.stringify({ id: "" }));
    expect(savedMic()).toBe(null);
  });

  it("finds the saved mic by id, then by name when its id changed", () => {
    expect(findSavedMic(devices, { id: "cam", label: "Webcam mic" })).toBe("cam");
    expect(findSavedMic(devices, { id: "0ld1d", label: "Headset" })).toBe("n3w1d");
    // Gone, or nameless and under a new id: nothing to pick.
    expect(findSavedMic(devices, { id: "0ld1d", label: "USB mic" })).toBe(null);
    expect(findSavedMic(devices, { id: "0ld1d", label: "" })).toBe(null);
    expect(findSavedMic(devices, null)).toBe(null);
  });
});
