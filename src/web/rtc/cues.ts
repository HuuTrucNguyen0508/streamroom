// Room sounds: short synthesized tones when a friend arrives, leaves, or writes while the chat is
// out of sight. They play through an <audio> element, like friends' voices, so they follow
// "Call plays on" and the mic's echo canceller recognizes them.

import type { AudioEngine } from "./audio.ts";

export type Cue = "join" | "leave" | "chat" | "ping";

const NOTES: Record<Cue, readonly number[]> = {
  join: [659.25, 880], // E5 then A5: rising
  leave: [880, 659.25], // A5 then E5: falling
  chat: [783.99], // G5
  ping: [1318.51, 1318.51], // E6 twice: a tap on the shoulder
};
const NOTE_S = 0.11;
const GAP_S = 0.07;
const PEAK = 0.08;

export class Cues {
  private out: MediaStreamAudioDestinationNode | null = null;

  constructor(private readonly audio: AudioEngine) {}

  /** Start the player early, so the first tone isn't clipped while it starts and finds its speaker. */
  prepare(): void {
    if (this.out || this.audio.ctx.state === "closed") return;
    this.out = this.audio.ctx.createMediaStreamDestination();
    this.audio.play("cue/", this.out.stream, 1);
  }

  play(cue: Cue): void {
    const ctx = this.audio.ctx;
    this.prepare();
    if (!this.out || ctx.state === "closed") return;
    let at = ctx.currentTime + 0.02;
    for (const hz of NOTES[cue]) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = hz;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(PEAK, at + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + NOTE_S);
      osc.connect(gain).connect(this.out);
      osc.start(at);
      osc.stop(at + NOTE_S + 0.02);
      osc.onended = () => gain.disconnect();
      at += NOTE_S + GAP_S - 0.05;
    }
  }
}
