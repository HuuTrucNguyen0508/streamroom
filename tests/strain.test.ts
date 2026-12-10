import { describe, expect, it } from "vitest";
import { LOWER_PRESET, ShareStrain } from "../src/web/rtc/strain.ts";
import { downloading, leaveNote, listNames, strainNote } from "../src/web/ui/notes.ts";
import type { CallView } from "../src/web/rtc/call.ts";

const rounds = (strain: ShareStrain<string>, n: number, reasons: Record<string, string | null | undefined>) => {
  let last = null as ReturnType<ShareStrain<string>["round"]>;
  for (let i = 0; i < n; i++) last = strain.round(new Map(Object.entries(reasons)));
  return last;
};

describe("ShareStrain", () => {
  it("ignores a viewer's first 20 s (the ramp-up), then judges the next 20 s", () => {
    const strain = new ShareStrain<string>();
    expect(rounds(strain, 19, { sam: "bandwidth" })).toBeNull();
    expect(rounds(strain, 1, { sam: "bandwidth" })).toEqual({ viewers: ["sam"], reason: "bandwidth" });
  });

  it("doesn't count a ramp-up that clears, like a Motion share settling on a fast link", () => {
    const strain = new ShareStrain<string>();
    expect(rounds(strain, 10, { sam: "bandwidth" })).toBeNull();
    expect(rounds(strain, 30, { sam: "none" })).toBeNull();
  });

  it("shows at 8 of 10 lowered and hides only at 5 or fewer, so a marginal link doesn't flap", () => {
    const strain = new ShareStrain<string>();
    rounds(strain, 10, { sam: "none" });
    rounds(strain, 3, { sam: "none" });
    expect(rounds(strain, 7, { sam: "bandwidth" })).toBeNull(); // 7 of 10
    expect(rounds(strain, 1, { sam: "bandwidth" })).not.toBeNull(); // 8 of 10
    // The oldest two samples were clear too, so the count holds at 8 for two rounds.
    expect(rounds(strain, 2, { sam: "none" })).not.toBeNull(); // 8 of 10
    expect(rounds(strain, 2, { sam: "none" })).not.toBeNull(); // 6 of 10: still shown
    expect(rounds(strain, 1, { sam: "none" })).toBeNull(); // 5 of 10
    expect(rounds(strain, 1, { sam: "bandwidth" })).toBeNull(); // 5 of 10 again: stays hidden
    expect(rounds(strain, 6, { sam: "none" })).toBeNull();
    expect(rounds(strain, 7, { sam: "bandwidth" })).toBeNull(); // 7 of 10 on the way back up: still hidden
    expect(rounds(strain, 1, { sam: "bandwidth" })).not.toBeNull(); // 8 of 10
  });

  it("names only the viewers affected, and calls the encoder out when it's the cause", () => {
    const strain = new ShareStrain<string>();
    expect(rounds(strain, 20, { sam: "cpu", ana: "none", lee: "cpu" })).toEqual({ viewers: ["sam", "lee"], reason: "cpu" });
  });

  it("forgets a viewer who left, so one who comes back warms up again", () => {
    const strain = new ShareStrain<string>();
    rounds(strain, 20, { sam: "bandwidth" });
    expect(rounds(strain, 1, { ana: "bandwidth" })).toBeNull();
    expect(rounds(strain, 19, { ana: "bandwidth", sam: "bandwidth" })).toEqual({ viewers: ["ana"], reason: "bandwidth" });
  });

  it("keeps a viewer's history through a round whose stats couldn't be read", () => {
    const strain = new ShareStrain<string>();
    rounds(strain, 19, { sam: "bandwidth" });
    expect(rounds(strain, 3, { sam: undefined })).toBeNull();
    expect(rounds(strain, 1, { sam: "bandwidth" })).not.toBeNull();
  });

  it("treats a browser without the stat as no strain", () => {
    expect(rounds(new ShareStrain<string>(), 30, { sam: null })).toBeNull();
  });

  it("offers both lighter presets from Max (games or code), Text and code then Saver from Motion, none from Saver", () => {
    expect(LOWER_PRESET).toEqual({ max: ["motion", "text"], motion: ["text", "saver"], text: ["saver"], saver: [] });
  });
});

describe("leave and strain wording", () => {
  it("lists names the way people say them", () => {
    expect(listNames(["Sam"])).toBe("Sam");
    expect(listNames(["Sam", "Ana"])).toBe("Sam and Ana");
    expect(listNames(["Sam", "Ana", "Lee"])).toBe("Sam, Ana and Lee");
  });

  it("counts friends still downloading, and not those who already have the file", () => {
    const view = {
      members: [{ id: "s", name: "Sam" }, { id: "a", name: "Ana" }, { id: "l", name: "Lee" }],
      transfers: { outgoing: new Map([
        ["f1", [{ to: "s", phase: "sending", sent: 1 }, { to: "a", phase: "delivered", sent: 9 }]],
        ["f2", [{ to: "l", phase: "queued", sent: 0 }]],
        ["f3", [{ to: "a", phase: "delivered", sent: 9 }]],
        // Every byte sent, not yet confirmed: Ana's copy still depends on this tab.
        ["f4", [{ to: "a", phase: "sent", sent: 9 }]],
        // To someone no longer in the room: not counted.
        ["f5", [{ to: "gone", phase: "sending", sent: 1 }]],
      ]) },
    } as unknown as Pick<CallView, "transfers" | "members">;
    const now = downloading(view);
    expect(now).toEqual({ names: ["Sam", "Ana", "Lee"], files: 3 });
    expect(leaveNote(now)).toBe("Sam, Ana and Lee are still downloading your files. Leaving now stops the downloads.");
    expect(leaveNote({ names: ["Sam"], files: 1 })).toBe("Sam is still downloading your file. Leaving now stops the download.");
    expect(leaveNote({ names: [], files: 0 }, { unsent: true, drafts: 0 })).toBe("Some board changes haven't synced yet. Leaving now discards them.");
    expect(leaveNote({ names: [], files: 0 }, { unsent: false, drafts: 1 })).toBe("You have an unshared notes draft on the board. Leaving now discards it.");
    expect(leaveNote({ names: [], files: 0 }, { unsent: true, drafts: 2 })).toBe("Some board changes haven't synced yet, and you have unshared notes drafts. Leaving now discards them.");
  });

  it("says who gets a worse share and why, with a tip only when there's nothing lighter", () => {
    expect(strainNote({ names: ["Sam"], everyone: false, reason: "bandwidth", lower: ["motion", "text"] }, "max"))
      .toBe("Sam gets your share at lower quality, because Max (4K) needs more than can be sent right now.");
    expect(strainNote({ names: ["Sam", "Ana"], everyone: true, reason: "cpu", lower: ["text"] }, "motion"))
      .toBe("Your friends get your share at lower quality, because this computer can't encode Motion and games fast enough.");
    expect(strainNote({ names: ["Sam"], everyone: true, reason: "bandwidth", lower: ["saver"] }, "text"))
      .toBe("Sam gets your share at lower quality, because Text and code needs more than can be sent right now.");
    expect(strainNote({ names: ["Sam"], everyone: true, reason: "bandwidth", lower: [] }, "saver"))
      .toBe("Sam gets your share at lower quality, because Saver needs more than can be sent right now. Sharing a smaller window can help.");
  });
});
