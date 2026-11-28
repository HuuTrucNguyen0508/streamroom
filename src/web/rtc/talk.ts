// Noticing that you're talking while muted, from your own mic level (never sent anywhere).

/** How often the level is read while you're muted. */
export const TALK_SAMPLE_MS = 100;
/** About -33 dBFS on the meter's -60..0 dB scale: speech into a headset, well above room hum. */
export const TALK_LEVEL = 0.45;
/** The last 2 seconds of samples... */
const WINDOW = 20;
/** ...of which 0.8 seconds must be voice. Speech has gaps, so the voice doesn't need to be continuous. */
const NEEDED = 8;

export class MutedTalk {
  private readonly recent: boolean[] = [];
  private loud = 0;

  /** Feed one level reading (0..1). True once enough of the last 2 seconds sounded like talking. */
  sample(level: number): boolean {
    const loud = level >= TALK_LEVEL;
    this.recent.push(loud);
    if (loud) this.loud++;
    if (this.recent.length > WINDOW && this.recent.shift()) this.loud--;
    return this.loud >= NEEDED;
  }

  reset(): void {
    this.recent.length = 0;
    this.loud = 0;
  }
}
