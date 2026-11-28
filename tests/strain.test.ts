import { describe, expect, it } from "vitest";
import { LOWER_PRESET, ShareStrain } from "../src/web/rtc/strain.ts";
import { downloading, leaveNote, listNames, strainNote } from "../src/web/ui/notes.ts";
import type { CallView } from "../src/web/rtc/call.ts";

const rounds = (strain: ShareStrain, n: number, reasons: Record<string, string | null>) => {
  let last = null as ReturnType<ShareStrain["round"]>;
  for (let i = 0; i < n; i++) last = strain.round(new Map(Object.entries(reasons)));
  return last;
};

describe("ShareStrain", () => {
  it("waits a full 20 s window, so a new viewer's ramp-up doesn't count", () => {
    const strain = new ShareStrain();
    expect(rounds(strain, 9, { sam: "bandwidth" })).toBeNull();
    expect(rounds(strain, 1, { sam: "bandwidth" })).toEqual({ viewers: ["sam"], reason: "bandwidth" });
  });

  it("needs 8 of 10 samples lowered, so a brief dip doesn't fire", () => {
    const strain = new ShareStrain();
    rounds(strain, 7, { sam: "bandwidth" });
    expect(rounds(strain, 3, { sam: "none" })).toBeNull();
    // It clears again once the share recovers.
    const s2 = new ShareStrain();
    rounds(s2, 10, { sam: "cpu" });
    expect(rounds(s2, 3, { sam: "none" })).toBeNull();
  });

  it("names only the viewers affected, and calls the encoder out when it's the cause", () => {
    const strain = new ShareStrain();
    expect(rounds(strain, 10, { sam: "cpu", ana: "none", lee: "cpu" })).toEqual({ viewers: ["sam", "lee"], reason: "cpu" });
  });

  it("forgets a viewer who left, and starts over for one who rejoins", () => {
    const strain = new ShareStrain();
    rounds(strain, 10, { sam: "bandwidth" });
    expect(rounds(strain, 1, { ana: "bandwidth" })).toBeNull();
    expect(rounds(strain, 9, { ana: "bandwidth", sam: "bandwidth" })).toEqual({ viewers: ["ana"], reason: "bandwidth" });
  });

  it("treats a browser without the stat as no strain", () => {
    expect(rounds(new ShareStrain(), 12, { sam: null })).toBeNull();
  });

  it("steps down one preset at a time and stops at Text and code", () => {
    expect(LOWER_PRESET).toEqual({ max: "motion", motion: "text", text: null });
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
      ]) },
    } as unknown as Pick<CallView, "transfers" | "members">;
    const now = downloading(view);
    expect(now).toEqual({ names: ["Sam", "Lee"], files: 2 });
    expect(leaveNote(now)).toBe("Sam and Lee are still downloading your files. Leaving now stops the downloads.");
    expect(leaveNote({ names: ["Sam"], files: 1 })).toBe("Sam is still downloading your file. Leaving now stops the download.");
  });

  it("says who gets a worse share and why, with a tip only when there's nothing lighter", () => {
    expect(strainNote({ names: ["Sam"], everyone: false, reason: "bandwidth", lower: "motion" }, "max"))
      .toBe("Sam gets your share at lower quality. The connection can't keep up with Max (4K).");
    expect(strainNote({ names: ["Sam", "Ana"], everyone: true, reason: "cpu", lower: "text" }, "motion"))
      .toBe("Your friends get your share at lower quality. This computer can't encode Motion and games fast enough.");
    expect(strainNote({ names: ["Sam"], everyone: true, reason: "bandwidth", lower: null }, "text"))
      .toBe("Sam gets your share at lower quality. The connection can't keep up with Text and code. Sharing a smaller window can help.");
  });
});
