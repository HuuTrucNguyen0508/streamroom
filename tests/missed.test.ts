import { describe, expect, it } from "vitest";
import type { ChatEntry, MemberId } from "../src/shared/protocol.ts";
import { entryKey, firstArrived, firstMissedOf, missed } from "../src/web/ui/missed.ts";
import { latestNotice } from "../src/web/ui/notes.ts";

const me = "me00000001" as MemberId;
const bea = "bea0000001" as MemberId;
const own = new Set<string>([me]);
const msg = (from: MemberId, seq: number, at = seq): ChatEntry => ({ seq, from, name: from === me ? "Ada" : "Bea", at, body: { kind: "text", text: `m${seq}` } });
const seqs = (n: number, from = bea, start = 1) => Array.from({ length: n }, (_, i) => msg(from, start + i));

describe("missed chat", () => {
  it("finds the first friend's message after the last one seen, skipping your own", () => {
    const chat = [...seqs(3), msg(me, 4), msg(bea, 5), msg(bea, 6)];
    expect(firstArrived(chat, own, entryKey(chat[2]!))).toEqual({ fresh: chat[4], replaced: false });
    expect(firstArrived(chat, own, entryKey(chat[5]!))).toEqual({ fresh: null, replaced: false });
  });

  it("counts from the first missed message and points at it", () => {
    const chat = [...seqs(3), msg(bea, 4), msg(me, 5), msg(bea, 6)];
    expect(missed(chat, own, firstMissedOf(chat[3]!))).toEqual({ count: 2, target: chat[3] });
    expect(missed(chat, own, null)).toEqual({ count: 0, target: null });
  });

  it("isn't fooled by a file card kept from before a room restarted its numbering", () => {
    // Bea's picture from the old room (seq 150) stays at the front; the new room counts from 1.
    const kept: ChatEntry = { ...msg(bea, 150, 1), body: { kind: "file", file: { id: "AAAAAAAAAAAAAAAA" as never, name: "p.png", size: 1, mime: "image/png" } } };
    const before = [kept, ...seqs(30, bea, 1).map((e) => ({ ...e, at: 1000 + e.seq }))];
    const lastSeen = entryKey(before.at(-1)!);
    // Ada's own message arrives: nothing missed.
    const withMine = [...before, { ...msg(me, 31), at: 2000 }];
    expect(firstArrived(withMine, own, lastSeen)).toEqual({ fresh: null, replaced: false });
    // Then five of Bea's: the first of them, not the old card.
    const five = [...withMine, ...seqs(5, bea, 32).map((e) => ({ ...e, at: 3000 + e.seq }))];
    const { fresh } = firstArrived(five, own, entryKey(withMine.at(-1)!));
    expect(fresh?.seq).toBe(32);
    expect(missed(five, own, firstMissedOf(fresh!))).toEqual({ count: 5, target: fresh });
  });

  it("starts over when the history was replaced (a rejoin)", () => {
    const old = seqs(60);
    const fresh = seqs(5).map((e) => ({ ...e, at: 9000 + e.seq }));
    expect(firstArrived(fresh, own, entryKey(old.at(-1)!))).toEqual({ fresh: null, replaced: true });
  });

  it("counts the friends' messages sent since the first missed one, once that one was trimmed", () => {
    const chat = seqs(10, bea, 100);
    const trimmed = msg(bea, 50);
    expect(missed(chat, own, firstMissedOf(trimmed))).toEqual({ count: 10, target: chat[0] });
  });

  it("after a trim, doesn't count a file card kept from before the first missed message", () => {
    // Ada had read Bea's file (kept at the front); the first message she missed (51) was trimmed.
    const kept: ChatEntry = { ...msg(bea, 1), body: { kind: "file", file: { id: "AAAAAAAAAAAAAAAA" as never, name: "p.png", size: 1, mime: "image/png" } } };
    const chat = [kept, ...seqs(500, bea, 52)];
    const result = missed(chat, own, firstMissedOf(msg(bea, 51)));
    expect(result.count).toBe(500);
    expect(result.target).toBe(chat[1]);
  });

  it("breaks a same-millisecond tie with the trimmed first missed message by number", () => {
    const kept: ChatEntry = { ...msg(bea, 50, 7000), body: { kind: "file", file: { id: "AAAAAAAAAAAAAAAA" as never, name: "p.png", size: 1, mime: "image/png" } } };
    const chat = [kept, ...seqs(500, bea, 52).map((e) => ({ ...e, at: 7000 }))];
    const result = missed(chat, own, firstMissedOf(msg(bea, 51, 7000)));
    expect(result.count).toBe(500);
    expect(result.target).toBe(chat[1]);
  });

  it("tells same-numbered messages apart by sender and time", () => {
    const a = msg(bea, 7, 100);
    const b = msg(bea, 7, 200);
    expect(entryKey(a)).not.toBe(entryKey(b));
  });
});

describe("the problem shown", () => {
  it("is the one raised last, or the other once that's cleared", () => {
    expect(latestNotice("notice", "Couldn't switch mic.", "Your microphone disconnected.")).toBe("Your microphone disconnected.");
    expect(latestNotice("error", "Couldn't switch mic.", "Your microphone disconnected.")).toBe("Couldn't switch mic.");
    expect(latestNotice("notice", "Couldn't switch mic.", null)).toBe("Couldn't switch mic.");
    expect(latestNotice("error", null, null)).toBeNull();
  });
});
