// Notices when a share can't be sent at the quality picked: the browser lowers it for a viewer
// because the connection, the preset's own bitrate cap or this computer's encoder can't keep up.

import type { PresetId } from "../../shared/protocol.ts";

export type StrainReason = "bandwidth" | "cpu";

export const STRAIN_SAMPLE_MS = 2000;
/**
 * A new send starts low and ramps up, and reports "bandwidth" while it does: up to 20 s for a
 * 1440p60 Motion share on a fast link. The first 20 s of each viewer's send don't count.
 */
const WARMUP = 10;
/** Then judge the last 20 s. */
const WINDOW = 10;
/** Lowered in 8 of the last 10 samples shows the note... */
const SHOW_AT = 8;
/** ...and it stays until 5 or fewer are, so a marginal link doesn't flap it every 2 s. */
const HIDE_AT = 5;

/**
 * The lighter presets to offer from each one, nearest first. Max serves both games and code, so it
 * offers both: Motion keeps 60 fps, Text and code keeps text sharp. Motion offers Text and code, then
 * Saver for an upload that can't carry 1440p. Saver is the lightest.
 */
export const LOWER_PRESET: Record<PresetId, readonly PresetId[]> = { max: ["motion", "text"], motion: ["text", "saver"], text: ["saver"], saver: [] };

export interface Strained<K> {
  /** Viewers whose share is lowered, in the order first seen. */
  viewers: K[];
  reason: StrainReason;
}

interface Viewer {
  seen: number;
  recent: (StrainReason | null)[];
  on: boolean;
}

export class ShareStrain<K> {
  private readonly viewers = new Map<K, Viewer>();

  /**
   * Record one round of qualityLimitationReason, one per viewer. `undefined` means the stats
   * couldn't be read this time: the viewer keeps their history. Viewers missing from a round are
   * forgotten, so one who comes back starts a fresh warm-up.
   */
  round(reasons: ReadonlyMap<K, string | null | undefined>): Strained<K> | null {
    for (const key of this.viewers.keys()) if (!reasons.has(key)) this.viewers.delete(key);
    const strained: K[] = [];
    let cpu = 0;
    let bandwidth = 0;
    for (const [key, raw] of reasons) {
      let v = this.viewers.get(key);
      if (!v) this.viewers.set(key, (v = { seen: 0, recent: [], on: false }));
      if (raw !== undefined) {
        v.seen++;
        if (v.seen > WARMUP) {
          v.recent.push(raw === "bandwidth" || raw === "cpu" ? raw : null);
          if (v.recent.length > WINDOW) v.recent.shift();
        }
      }
      if (v.recent.length < WINDOW) continue;
      const limited = v.recent.filter((r) => r !== null);
      v.on = v.on ? limited.length > HIDE_AT : limited.length >= SHOW_AT;
      if (!v.on) continue;
      strained.push(key);
      for (const r of limited) if (r === "cpu") cpu++; else bandwidth++;
    }
    return strained.length ? { viewers: strained, reason: cpu > bandwidth ? "cpu" : "bandwidth" } : null;
  }

  reset(): void {
    this.viewers.clear();
  }
}
