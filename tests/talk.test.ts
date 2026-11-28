import { describe, expect, it } from "vitest";
import { MutedTalk, TALK_LEVEL } from "../src/web/rtc/talk.ts";

const loud = TALK_LEVEL + 0.1;
const quiet = TALK_LEVEL - 0.2;

describe("MutedTalk", () => {
  it("fires after 0.8 s of voice, even with gaps between words", () => {
    const talk = new MutedTalk();
    // Two samples of voice, one of silence: speech with pauses.
    const pattern = [loud, loud, quiet];
    const fired: number[] = [];
    for (let i = 0; i < 20; i++) if (talk.sample(pattern[i % 3]!)) fired.push(i);
    // The 8th loud sample is the 11th sample overall.
    expect(fired[0]).toBe(10);
  });

  it("ignores short sounds: a cough or a door", () => {
    const talk = new MutedTalk();
    let fired = false;
    for (let round = 0; round < 10; round++) {
      // Half a second of noise, then 1.5 s of quiet.
      for (let i = 0; i < 5; i++) fired ||= talk.sample(loud);
      for (let i = 0; i < 15; i++) fired ||= talk.sample(quiet);
    }
    expect(fired).toBe(false);
  });

  it("ignores steady room hum below the talking level", () => {
    const talk = new MutedTalk();
    let fired = false;
    for (let i = 0; i < 200; i++) fired ||= talk.sample(quiet);
    expect(fired).toBe(false);
  });

  it("only counts the last 2 seconds", () => {
    const talk = new MutedTalk();
    for (let i = 0; i < 7; i++) talk.sample(loud);
    for (let i = 0; i < 20; i++) talk.sample(quiet);
    // The old 7 have left the window: one more loud sample isn't enough.
    expect(talk.sample(loud)).toBe(false);
  });

  it("starts over after reset", () => {
    const talk = new MutedTalk();
    for (let i = 0; i < 7; i++) talk.sample(loud);
    talk.reset();
    expect(talk.sample(loud)).toBe(false);
  });
});
