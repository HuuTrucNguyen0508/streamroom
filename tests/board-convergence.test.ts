import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Rooms, type Effect } from "../src/server/rooms.ts";
import { BOARD_COMPACT_POSITION, toBase64 } from "../src/shared/board.ts";
import { RESUME_GRACE_MS, type BoardReply, type BoardUpdate, type MemberState, type RoomId } from "../src/shared/protocol.ts";
import { MAX_VOTES, voterKey } from "../src/shared/votes.ts";
import { BOARD_ACK_MS, BOARD_FLUSH_MS, Board, type BoardContent } from "../src/web/rtc/board.ts";

const ROOM = "AAAAAAAAAAAAAAAAAAAAAA" as RoomId;
const state: MemberState = { muted: false, hasMic: true, share: null };
const secretOf = (who: string) => `${who}${"_".repeat(22)}`.slice(0, 22);

/** Fixed seed list: 10 deterministic scenarios run in ~1 s total. */
const SEEDS = [101, 202, 303, 404, 505, 606, 707, 808, 909, 1010] as const;

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Shared view of a board, stripping viewer-specific `mine` and `choice` flags on votes. */
function sharedView(content: BoardContent) {
  return {
    items: content.items,
    notes: content.notes,
    votes: content.votes.map(({ mine: _mine, choice: _choice, ...rest }) => rest),
  };
}

interface Tab {
  name: string;
  browser: string;
  secret: string;
  conn: string;
  id: string;
  resume: string | null;
  online: boolean;
  dropReply: boolean;
  notices: string[];
  board: Board;
}

describe("multi-tab board convergence (seeded)", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(SEEDS)("3 tabs converge with a fresh server reader under edits, drops, dropped replies, and compaction (seed %i)", (seed) => {
    const next = rng(seed);
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!;
    const int = (max: number) => Math.floor(next() * max);

    let now = 0;
    const rooms = new Rooms({ now: () => now, maxMembers: 10 });
    const tabs: Tab[] = [];
    let conns = 0;
    let compactSeq = 0;

    const deliver = (effects: Effect[]) => {
      for (const e of effects) {
        if (e.kind !== "send") continue;
        const to = tabs.find((t) => t.online && t.conn === e.to);
        if (!to) continue;
        if (e.msg.t === "board") to.board.receive(e.msg.update);
        if (e.msg.t === "board-snapshot") to.board.receiveSnapshot(e.msg);
        if (e.msg.t === "board-reply") {
          if (to.dropReply) {
            to.dropReply = false;
            continue;
          }
          to.board.reply(e.msg as BoardReply);
        }
      }
    };

    const join = (t: Tab) => {
      t.conn = `c${++conns}`;
      t.online = true;
      const r = rooms.join(t.conn, ROOM, t.name, state, t.resume, t.resume !== null, t.board.writerId, t.secret);
      const joined = r.effects.find((e) => e.kind === "send" && e.to === t.conn && e.msg.t === "joined");
      if (!r.ok || joined?.kind !== "send" || joined.msg.t !== "joined") throw new Error("join failed");
      t.id = joined.msg.you;
      t.resume = joined.msg.resume;
      deliver(r.effects.filter((e) => e !== joined));
      t.board.joined(joined.msg.boardEpoch, {
        board: joined.msg.board,
        generation: joined.msg.boardGeneration,
        settled: joined.msg.boardSettled,
        splitStaging: joined.msg.boardSplitStaging === true,
        ...(joined.msg.boardBallotRev !== undefined ? { ballotRev: joined.msg.boardBallotRev } : {}),
      });
    };

    const makeTab = (name: string, browser: string): Tab => {
      const t: Tab = {
        name,
        browser,
        secret: secretOf(browser),
        conn: "",
        id: "",
        resume: null,
        online: false,
        dropReply: false,
        notices: [],
        board: new Board({
          send: (update: BoardUpdate) => {
            if (!t.online) return;
            deliver(rooms.board(t.conn, update));
          },
          changed: () => undefined,
          notice: (message) => { t.notices.push(message); },
          name: () => t.name,
          voter: () => voterKey(ROOM, t.secret),
          host: () => rooms.info(ROOM)?.hostId === t.id,
        }),
      };
      tabs.push(t);
      join(t);
      return t;
    };

    // Every other seed gives tabs 2 & 3 the same browser voter key to stress multi-tab ballot races.
    const sameBrowser = seed % 2 === 0;
    makeTab("Ada", "ada");
    makeTab("Ben", "ben");
    makeTab("Cy", sameBrowser ? "ben" : "cy");

    const words = ["milk", "eggs", "tacos", "pizza", "chess", "go", "語", "音", "snacks", "cards"];
    let compactions = 0;
    const forceCompact = () => {
      // Join a temporary helper, push a long-pos row to force compaction, then leave.
      const conn = `cmp-${++compactSeq}`;
      const r = rooms.join(conn, ROOM, "Compactor", state, null);
      const joined = r.effects.find((e) => e.kind === "send" && e.to === conn && e.msg.t === "joined");
      if (!r.ok || joined?.kind !== "send" || joined.msg.t !== "joined") throw new Error("compactor join failed");
      const beforeGen = joined.msg.boardGeneration;
      const doc = new Y.Doc();
      const map = new Y.Map<unknown>();
      const id = `cmp-row-${compactSeq}`;
      for (const [k, v] of Object.entries({
        id, text: "cmp", done: false, doneBy: null, by: "Compactor", pos: "V".repeat(BOARD_COMPACT_POSITION),
      })) map.set(k, v);
      doc.getArray("items").push([map]);
      const update = toBase64(Y.encodeStateAsUpdate(doc));
      doc.destroy();
      // Advance clock enough so compaction bucket refills across forced compactions.
      now += 11_000;
      const effects = rooms.board(conn, { t: "board", generation: beforeGen, seq: 1, update });
      const snap = effects.find((e) => e.kind === "send" && e.msg.t === "board-snapshot");
      expect(snap).toBeDefined();
      if (snap?.kind === "send" && snap.msg.t === "board-snapshot") {
        expect(snap.msg.generation).toBe(beforeGen + 1);
      }
      compactions++;
      deliver(effects);
      deliver(rooms.leave(conn, true));
    };

    const STEPS = 120;
    for (let step = 0; step < STEPS; step++) {
      if (step === 60) forceCompact();
      const t = pick(tabs);
      const roll = next();
      if (roll < 0.14) {
        t.board.addItem(`${pick(words)} ${step}`);
      } else if (roll < 0.24 && t.board.content.items.length > 0) {
        const item = pick(t.board.content.items);
        t.board.setItemText(item.id, `${pick(words)}-${step}`);
        // Half the time, have a second tab rename the same row too so concurrent and sequential same-row renames are stressed.
        if (next() < 0.5) {
          const other = pick(tabs.filter((x) => x !== t));
          if (other.board.content.items.some((i) => i.id === item.id)) {
            other.board.setItemText(item.id, `${pick(words)}-alt-${step}`);
          }
        }
      } else if (roll < 0.33 && t.board.content.items.length > 0) {
        const item = pick(t.board.content.items);
        t.board.setDone(item.id, !item.done);
      } else if (roll < 0.42 && t.board.content.items.length >= 2) {
        const idx = int(t.board.content.items.length);
        const dir: -1 | 1 = idx === 0 ? 1 : idx === t.board.content.items.length - 1 ? -1 : (next() < 0.5 ? -1 : 1);
        t.board.move(t.board.content.items[idx]!.id, dir);
      } else if (roll < 0.49 && t.board.content.items.length > 0) {
        t.board.remove(pick(t.board.content.items).id);
      } else if (roll < 0.62) {
        const cur = t.board.content.notes;
        const pos = int(cur.length + 1);
        const del = cur.length > 0 && next() < 0.4 ? Math.min(cur.length - pos, 1 + int(5)) : 0;
        const ins = next() < 0.8 ? `${pick(words)} ` : "";
        t.board.editNotes(cur.slice(0, pos) + ins + cur.slice(pos + del));
      } else if (roll < 0.70) {
        t.board.startVote(`Q${step} ${pick(words)}?`, [pick(words), `alt-${step}`, ...(next() < 0.4 ? [`third-${step}`] : [])]);
      } else if (roll < 0.80 && t.board.content.votes.length > 0) {
        const v = pick(t.board.content.votes);
        const choice = next() < 0.25 ? null : pick(v.options).id;
        t.board.castVote(v.id, choice);
      } else if (roll < 0.84 && t.board.content.votes.length > 0) {
        t.board.closeVote(pick(t.board.content.votes).id);
      } else if (roll < 0.88 && t.board.content.votes.length > 0) {
        t.board.removeVote(pick(t.board.content.votes).id);
      } else if (roll < 0.92) {
        // Drop the next reply on a live tab to exercise BOARD_ACK_MS resend.
        if (t.online) t.dropReply = true;
      } else if (roll < 0.97) {
        // Toggle offline/online while keeping at least one tab in the room so the epoch stays alive.
        const onlineCount = tabs.filter((x) => x.online).length;
        if (t.online && onlineCount > 1) {
          const deliberate = next() < 0.35;
          t.online = false;
          t.board.offline();
          deliver(rooms.leave(t.conn, deliberate));
        } else if (!t.online) {
          join(t);
        }
      } else {
        forceCompact();
      }

      // Vary step timing so edits sometimes batch and race concurrently across tabs before flushing.
      const dt = next() < 0.08 ? RESUME_GRACE_MS + 100 : next() < 0.45 ? BOARD_FLUSH_MS + 20 : 30;
      now += dt;
      vi.advanceTimersByTime(dt > RESUME_GRACE_MS ? BOARD_FLUSH_MS + 20 : dt);
      if (dt > RESUME_GRACE_MS) deliver(rooms.sweep());
    }

    // Reconnect every tab, stop dropping replies, and drain all queues.
    for (const t of tabs) {
      t.dropReply = false;
      if (!t.online) join(t);
    }
    for (let round = 0; round < 30; round++) {
      now += 1500;
      deliver(rooms.sweep());
      vi.advanceTimersByTime(BOARD_ACK_MS + BOARD_FLUSH_MS);
      if (tabs.every((t) => !t.board.unsent && !t.board.pending)) break;
    }

    for (const t of tabs) {
      expect(t.board.unsent).toBe(false);
      expect(t.board.pending).toBe(false);
    }
    expect(compactions).toBeGreaterThan(0);

    // Join a fresh 4th reader from the server and verify every tab matches it byte-for-byte in content.
    const fresh = makeTab("Fresh", "fresh");
    const expected = sharedView(fresh.board.content);
    for (const t of tabs.slice(0, 3)) {
      expect(sharedView(t.board.content)).toEqual(expected);
    }

    // Open votes must never have more ballots than distinct present voters.
    const presentVoters = new Set(tabs.map((t) => t.secret)).size;
    for (const v of fresh.board.content.votes) {
      if (!v.closed) expect(v.total).toBeLessThanOrEqual(presentVoters);
    }

    // Sequential renames of the same row across tabs (including lost reply, offline resend, and compaction)
    // must never produce false drafts or concurrent-edit notices.
    const [ada, ben, cy] = tabs as [Tab, Tab, Tab];
    const drain = () => {
      for (let round = 0; round < 15; round++) {
        now += 1500;
        vi.advanceTimersByTime(BOARD_ACK_MS + BOARD_FLUSH_MS);
        if (tabs.every((t) => !t.online || !t.board.unsent)) break;
      }
    };
    const draftsBefore = new Map(tabs.slice(0, 3).map((t) => [t, t.board.refusedItems.length]));
    for (const t of tabs.slice(0, 3)) t.notices.length = 0;
    if (ada.board.content.items.length === 0) {
      expect(ada.board.addItem("seq-start")).toBeNull();
      drain();
    }
    const seqRowId = ada.board.content.items[0]!.id;

    // 1. Ada renames with a dropped reply; Ben sees it and sequentially renames; Ada resends for duplicate ok.
    ada.dropReply = true;
    expect(ada.board.setItemText(seqRowId, `seq-ada-${seed}`)).toBeNull();
    vi.advanceTimersByTime(BOARD_FLUSH_MS + 20);
    expect(ben.board.content.items.find((i) => i.id === seqRowId)?.text).toBe(`seq-ada-${seed}`);
    expect(ben.board.setItemText(seqRowId, `seq-ben-1-${seed}`)).toBeNull();
    vi.advanceTimersByTime(BOARD_FLUSH_MS + 20);
    drain();

    // 2. Ben renames, drops while Cy sequentially renames twice and compaction runs, then Ben reconnects.
    expect(ben.board.setItemText(seqRowId, `seq-ben-2-${seed}`)).toBeNull();
    drain();
    ben.online = false;
    ben.board.offline();
    deliver(rooms.leave(ben.conn, false));
    expect(cy.board.setItemText(seqRowId, `seq-cy-1-${seed}`)).toBeNull();
    drain();
    expect(cy.board.setItemText(seqRowId, `seq-cy-2-${seed}`)).toBeNull();
    drain();
    forceCompact();
    join(ben);
    drain();

    for (const t of [ada, ben, cy]) {
      expect(t.board.content.items.find((i) => i.id === seqRowId)?.text).toBe(`seq-cy-2-${seed}`);
      expect(t.board.refusedItems.length).toBe(draftsBefore.get(t));
      expect(t.notices).toEqual([]);
    }

    // Verify departure withdrawal explicitly: expected voters before and after resume grace expires.
    const hostTab = tabs.find((t) => rooms.info(ROOM)?.hostId === t.id) ?? ada;
    if (hostTab.board.content.votes.length >= MAX_VOTES) {
      hostTab.board.removeVote(hostTab.board.content.votes[0]!.id);
      drain();
    }
    expect(ada.board.startVote("Grace check?", ["Stay", "Leave"])).toBeNull();
    drain();
    const graceVote = ada.board.content.votes.find((v) => v.question === "Grace check?")!;
    const stayId = graceVote.options.find((o) => o.text === "Stay")!.id;
    const leaveId = graceVote.options.find((o) => o.text === "Leave")!.id;
    expect(ada.board.castVote(graceVote.id, stayId)).toBeNull();
    expect(ben.board.castVote(graceVote.id, leaveId)).toBeNull();
    if (!sameBrowser) expect(cy.board.castVote(graceVote.id, stayId)).toBeNull();
    drain();
    const tallyOf = (t: Tab) => {
      const v = t.board.content.votes.find((x) => x.id === graceVote.id)!;
      return Object.fromEntries(v.options.map((o) => [o.text, o.voters]));
    };
    const expectedStay = sameBrowser ? ["Ada"] : ["Ada", "Cy"];
    expect(tallyOf(ada)).toEqual({ Stay: expectedStay, Leave: ["Ben"] });

    // Unclean drop of Ben. On same-browser seeds Cy still holds Ben's voter key, so the ballot survives past grace until Cy also drops.
    ben.online = false;
    ben.board.offline();
    deliver(rooms.leave(ben.conn, false));
    if (sameBrowser) {
      now += RESUME_GRACE_MS + 100;
      deliver(rooms.sweep());
      expect(tallyOf(ada)).toEqual({ Stay: ["Ada"], Leave: ["Ben"] });
      cy.online = false;
      cy.board.offline();
      deliver(rooms.leave(cy.conn, false));
    }

    // Before grace expires, the dropped voter's ballot stays counted.
    now += RESUME_GRACE_MS - 100;
    deliver(rooms.sweep());
    expect(tallyOf(ada)).toEqual({ Stay: expectedStay, Leave: ["Ben"] });

    // After grace expires, the dropped voter's open ballot is withdrawn everywhere.
    now += 200;
    deliver(rooms.sweep());
    expect(tallyOf(ada)).toEqual({ Stay: expectedStay, Leave: [] });
    if (!sameBrowser) expect(tallyOf(cy)).toEqual({ Stay: expectedStay, Leave: [] });
    const freshAfter = makeTab("FreshAfter", "fresh-after");
    expect(tallyOf(freshAfter)).toEqual({ Stay: expectedStay, Leave: [] });
    expect(sharedView(ada.board.content)).toEqual(sharedView(freshAfter.board.content));

    for (const t of tabs) t.board.close();
  });
});
