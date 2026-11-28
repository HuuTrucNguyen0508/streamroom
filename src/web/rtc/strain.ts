// Notices when a share can't be sent at the quality picked: the browser lowers it for a viewer
// because the connection (or this computer's encoder) can't keep up.

import type { PresetId } from "../../shared/protocol.ts";

export type StrainReason = "bandwidth" | "cpu";

export const STRAIN_SAMPLE_MS = 2000;
/** The last 20 seconds of samples. A new viewer's send starts low and ramps up, so it needs a full window. */
const WINDOW = 10;
const NEEDED = 8;

/** One step down from each preset; Text and code is the lightest. */
export const LOWER_PRESET: Record<PresetId, PresetId | null> = { max: "motion", motion: "text", text: null };

export interface Strained {
  /** Viewers whose share is lowered, by key, in the order first seen. */
  viewers: string[];
  reason: StrainReason;
}

export class ShareStrain {
  private readonly samples = new Map<string, (StrainReason | null)[]>();

  /** Record one viewer's qualityLimitationReason. Viewers not sampled in a round are forgotten. */
  round(reasons: ReadonlyMap<string, string | null>): Strained | null {
    for (const key of this.samples.keys()) if (!reasons.has(key)) this.samples.delete(key);
    for (const [key, raw] of reasons) {
      const reason: StrainReason | null = raw === "bandwidth" || raw === "cpu" ? raw : null;
      const list = this.samples.get(key) ?? [];
      list.push(reason);
      if (list.length > WINDOW) list.shift();
      this.samples.set(key, list);
    }
    const viewers: string[] = [];
    let cpu = 0;
    let bandwidth = 0;
    for (const [key, list] of this.samples) {
      if (list.length < WINDOW) continue;
      const limited = list.filter((r) => r !== null);
      if (limited.length < NEEDED) continue;
      viewers.push(key);
      for (const r of limited) if (r === "cpu") cpu++; else bandwidth++;
    }
    return viewers.length ? { viewers, reason: cpu > bandwidth ? "cpu" : "bandwidth" } : null;
  }

  reset(): void {
    this.samples.clear();
  }
}
