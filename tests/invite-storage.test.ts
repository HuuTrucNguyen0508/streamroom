import { afterEach, expect, it, vi } from "vitest";
import { PermanentRooms, Room } from "../src/cloudflare/worker.ts";
import { KEPT_BOARD_MS, keptBoardMeta } from "../src/server/kept-boards.ts";
import { ROOM_IDLE_MS } from "../src/shared/host.ts";
import { newRoomId } from "../src/shared/protocol.ts";

function fixture() {
  const records = new Map<string, unknown>();
  let alarm = 0;
  let transactions = 0;
  let alarmDeletes = 0;
  const pending: Promise<unknown>[] = [];
  // Only storage methods used by these HTTP/alarm paths. No socket APIs are mocked.
  const ctx = {
    waitUntil(promise: Promise<unknown>) { pending.push(promise); },
    storage: {
      kv: {
        get: (key: string) => records.get(key),
        put: (key: string, value: unknown) => { records.set(key, value); },
        delete: (key: string) => records.delete(key),
        list: ({ prefix }: { prefix: string }) => [...records].filter(([key]) => key.startsWith(prefix)),
      },
      transactionSync: (run: () => void) => { transactions++; return run(); },
      async get(key: string) { return records.get(key); },
      async put(key: string, value: unknown) { records.set(key, value); },
      async setAlarm(value: number) { alarm = value; },
      async deleteAll() { records.clear(); },
      async deleteAlarm() { alarmDeletes++; alarm = 0; },
      async delete(key: string) { return records.delete(key); },
      async list({ prefix }: { prefix: string }) { return new Map([...records].filter(([k]) => k.startsWith(prefix))); },
    },
  } as unknown as ConstructorParameters<typeof Room>[0];
  return {
    ctx,
    records,
    alarm: () => alarm,
    transactions: () => transactions,
    alarmDeletes: () => alarmDeletes,
    flush: async () => { await Promise.all(pending.splice(0)); },
  };
}
afterEach(() => vi.useRealTimers());
it("DO invite exists before any host joins and survives a new object instance halfway to expiry", async () => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  const f = fixture(), id = newRoomId();
  const room = new Room(f.ctx);
  expect((await room.fetch(new Request(`http://localhost/api/rooms/${id}`))).status).toBe(404);
  expect((await room.fetch(new Request(`http://localhost/create/${id}`, { method: "POST" }))).ok).toBe(true);
  expect(f.alarm()).toBe(1000 + ROOM_IDLE_MS);
  vi.setSystemTime(1000 + ROOM_IDLE_MS / 2);
  const restarted = new Room(f.ctx);
  expect(await (await restarted.fetch(new Request(`http://localhost/api/rooms/${id}`))).json()).toEqual({ members: 0, max: 3, locked: false, permanent: false, name: null });
});
it("DO rejects expired invite before alarm delivery, and alarm deletes storage", async () => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  const f = fixture(), id = newRoomId(), room = new Room(f.ctx);
  await room.fetch(new Request(`http://localhost/create/${id}`, { method: "POST" }));
  vi.setSystemTime(1000 + ROOM_IDLE_MS);
  expect((await room.fetch(new Request(`http://localhost/api/rooms/${id}`))).status).toBe(404);
  expect((await room.fetch(new Request(`http://localhost/ws?room=${id}`))).status).toBe(404);
  await room.alarm();
  expect(f.records.size).toBe(0);
});
it("an early DO alarm retains an unexpired invite and reschedules", async () => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  const f = fixture(), id = newRoomId(), room = new Room(f.ctx);
  await room.fetch(new Request(`http://localhost/create/${id}`, { method: "POST" }));
  vi.setSystemTime(2000); await room.alarm();
  expect([...f.records.keys()].sort()).toEqual(["expires", "seats"]); expect(f.alarm()).toBe(1000 + ROOM_IDLE_MS);
});
it("DO keeps the seat count chosen at creation across object restarts", async () => {
  const f = fixture(), id = newRoomId();
  await new Room(f.ctx).fetch(new Request(`http://localhost/create/${id}?seats=7`, { method: "POST" }));
  const restarted = new Room(f.ctx);
  expect(await (await restarted.fetch(new Request(`http://localhost/api/rooms/${id}`))).json()).toEqual({ members: 0, max: 7, locked: false, permanent: false, name: null });
  const bad = newRoomId();
  await new Room(f.ctx).fetch(new Request(`http://localhost/create/${bad}?seats=40`, { method: "POST" }));
  expect(f.records.get("seats")).toBe(3);
});
it("a permanent DO room outlives its idle deadline and alarms, until deleted", async () => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  const f = fixture(), id = newRoomId();
  await new Room(f.ctx).fetch(new Request(`http://localhost/create/${id}?seats=5&permanent=1&name=Friday%20games`, { method: "POST" }));
  vi.setSystemTime(1000 + ROOM_IDLE_MS * 100);
  const restarted = new Room(f.ctx);
  await restarted.alarm();
  expect(await (await restarted.fetch(new Request(`http://localhost/api/rooms/${id}`))).json()).toEqual({ members: 0, max: 5, locked: false, permanent: true, name: "Friday games" });
  expect((await restarted.fetch(new Request(`http://localhost/delete/${id}`, { method: "POST" }))).status).toBe(204);
  expect(f.records.size).toBe(0);
  expect((await restarted.fetch(new Request(`http://localhost/api/rooms/${id}`))).status).toBe(404);
});
it("a kept Board expires from DO storage while its invite stays available", async () => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  const f = fixture(), id = newRoomId(), room = new Room(f.ctx);
  await room.fetch(new Request(`http://localhost/create/${id}?permanent=1`, { method: "POST" }));
  f.records.set("board:meta", { ...keptBoardMeta(1000), chunks: 2 });
  f.records.set("board:0", Uint8Array.of(1));
  f.records.set("board:1", Uint8Array.of(2));

  vi.setSystemTime(1000 + KEPT_BOARD_MS - 1);
  await room.alarm();
  expect(f.alarm()).toBe(1000 + KEPT_BOARD_MS);
  expect(f.records.has("board:1")).toBe(true);

  vi.setSystemTime(1000 + KEPT_BOARD_MS);
  await room.alarm();
  expect([...f.records.keys()].sort()).toEqual(["permanent", "seats"]);
  expect((await room.fetch(new Request(`http://localhost/api/rooms/${id}`))).ok).toBe(true);
});

it("skips empty board deletes and clears dangling alarms on corrupt loads", async () => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  const f = fixture(), id = newRoomId(), room = new Room(f.ctx);
  await room.fetch(new Request(`http://localhost/create/${id}?permanent=1`, { method: "POST" }));
  const boards = (room as unknown as { boards: { keep: (roomId: typeof id, board: Uint8Array | null) => void; restore: (roomId: typeof id) => Uint8Array | null } }).boards;

  boards.keep(id, null);
  await f.flush();
  expect(f.transactions()).toBe(0);
  expect(f.alarmDeletes()).toBe(0);

  f.records.set("board:meta", { ...keptBoardMeta(1000), chunks: 2 });
  f.records.set("board:0", Uint8Array.of(1));
  await f.ctx.storage.setAlarm(1000 + KEPT_BOARD_MS);
  expect(boards.restore(id)).toBeNull();
  await f.flush();
  expect(f.records.has("board:meta")).toBe(false);
  expect(f.records.has("board:0")).toBe(false);
  expect(f.alarm()).toBe(0);
  expect(f.alarmDeletes()).toBe(1);

  // A 2-chunk (>128 KiB) board round-trips cleanly and drops board:1 when it shrinks to 1 chunk.
  const big = new Uint8Array(160 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
  boards.keep(id, big);
  await f.flush();
  expect(f.records.get("board:meta")).toMatchObject({ chunks: 2 });
  expect(f.records.has("board:1")).toBe(true);
  expect(boards.restore(id)).toEqual(big);
  await f.flush();

  const small = Uint8Array.of(7, 8, 9);
  boards.keep(id, small);
  await f.flush();
  expect(f.records.get("board:meta")).toMatchObject({ chunks: 1 });
  expect(f.records.has("board:1")).toBe(false);
  expect(boards.restore(id)).toEqual(small);
  await f.flush();
});

it("the permanent room list adds, lists, and removes rooms", async () => {
  const f = fixture(), a = newRoomId(), b = newRoomId();
  const list = new PermanentRooms(f.ctx);
  await list.fetch(new Request(`http://localhost/add/${a}?seats=4&name=Movie%20night`, { method: "POST" }));
  await list.fetch(new Request(`http://localhost/add/${b}?seats=2`, { method: "POST" }));
  const rooms = (await (await list.fetch(new Request("http://localhost/list"))).json() as { rooms: unknown[] }).rooms;
  expect(rooms).toHaveLength(2);
  expect(rooms).toContainEqual({ id: a, seats: 4, name: "Movie night" });
  expect((await list.fetch(new Request(`http://localhost/remove/${a}`, { method: "POST" }))).status).toBe(204);
  expect((await list.fetch(new Request(`http://localhost/remove/${a}`, { method: "POST" }))).status).toBe(404);
  expect(await (await list.fetch(new Request("http://localhost/list"))).json()).toEqual({ rooms: [{ id: b, seats: 2, name: null }] });
});
