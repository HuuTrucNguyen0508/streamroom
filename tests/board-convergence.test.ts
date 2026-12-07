import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Rooms, type Effect } from "../src/server/rooms.ts";
import { BOARD_COMPACT_POSITION, toBase64 } from "../src/shared/board.ts";
import { RESUME_GRACE_MS, type BoardReply, type BoardUpdate, type MemberState, type RoomId } from "../src/shared/protocol.ts";
import { voterKey } from "../src/shared/votes.ts";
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
        board: new Board({
          send: (update: BoardUpdate) => {
            if (!t.online) return;
            deliver(rooms.board(t.conn, update));
          },
          changed: () => undefined,
          notice: () => undefined,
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
    const forceCompact = () => {
      // Join a temporary helper, push a long-pos row to force compaction, then remove it.
      const conn = `cmp-${++compactSeq}`;
      const r = rooms.join(conn, ROOM, "Compactor", state, null);
      const joined = r.effects.find((e) => e.kind === "send" && e.to === conn && e.msg.t === "joined");
      if (!r.ok || joined?.kind !== "send" || joined.msg.t !== "joined") return;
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
      deliver(rooms.board(conn, { t: "board", generation: joined.msg.boardGeneration, seq: 1, update }));
      deliver(rooms.leave(conn, true));
    };

    const STEPS = 120;
    for (let step = 0; step < STEPS; step++) {
      const t = pick(tabs);
      const roll = next();
      if (roll < 0.14) {
        t.board.addItem(`${pick(words)} ${step}`);
      } else if (roll < 0.24 && t.board.content.items.length > 0) {
        const item = pick(t.board.content.items);
        t.board.setItemText(item.id, `${pick(words)}-${step}`);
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

    for (const t of tabs) t.board.close();
  });
});
