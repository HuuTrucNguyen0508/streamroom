import { DEFAULT_SEATS, PING_INTERVAL_MS, SILENT_DROP_MS, cleanName, isDeliberateLeave, isRoomId, newRoomId, parseSeats, randomId, type RoomId } from "../shared/protocol.ts";
import { KEPT_BOARD_MS, keptBoardMeta, keptBoardUsable, type KeptBoardMeta } from "../server/kept-boards.ts";
import { Rooms, type BoardKeeper, type Effect } from "../server/rooms.ts";
import { SignalingSession, applyEffects } from "../server/signaling.ts";
import { cloudflareIce, type TurnSecrets } from "./turn.ts";

import { ROOM_IDLE_MS, HostAttempts, hostCookie, hostToken, isHost, parsePermanentRooms, parseRoomRequest, passphraseMatches, sameOrigin, type PermanentRoom } from "../shared/host.ts";
const attempts = new HostAttempts();
let warned = false;
interface Env extends TurnSecrets {
  HOST_PASSPHRASE?: string;
  ASSETS: Fetcher;
  ROOMS: DurableObjectNamespace;
  PERMANENT_ROOMS: DurableObjectNamespace;
}

const SECURITY_HEADERS = {
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "microphone=(self), display-capture=(self), fullscreen=(self)",
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'",
};

function json(value: unknown): Response {
  return Response.json(value, { headers: { "Cache-Control": "no-store" } });
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const secret = env.HOST_PASSPHRASE ?? "";
  if (!secret && !warned) { console.warn("HOST_PASSPHRASE is unset: room creation and ICE access are open."); warned = true; }
  const host = await isHost(request.headers.get("Cookie"), secret);
  const stub = (id: string) => env.ROOMS.get(env.ROOMS.idFromName(id));
  const exists = async (id: string) => isRoomId(id) && (await stub(id).fetch(new Request(`${url.origin}/api/rooms/${id}`))).ok;
  const create = async (seats: number, permanent = false, name: string | null = null) => {
    const id = newRoomId();
    const query = new URLSearchParams({ seats: String(seats) });
    if (permanent) query.set("permanent", "1");
    if (permanent && name) query.set("name", name);
    await stub(id).fetch(new Request(`${url.origin}/create/${id}?${query}`, { method: "POST" }));
    if (permanent) await index().fetch(new Request(`${url.origin}/add/${id}?${query}`, { method: "POST" }));
    return id;
  };
  // Durable Objects can't be listed, so one object keeps the list of permanent rooms.
  const index = () => env.PERMANENT_ROOMS.get(env.PERMANENT_ROOMS.idFromName("all"));
  const deleting = request.method === "DELETE" ? /^\/api\/rooms\/([^/]+)$/.exec(path)?.[1] : undefined;
  if (deleting !== undefined) {
    if (!sameOrigin(request.headers.get("Origin"), url)) return new Response("Forbidden origin", { status: 403 });
    if (!host) return new Response("Host session required", { status: 403 });
    if (!isRoomId(deleting)) return new Response("Unknown room", { status: 404 });
    const removed = await index().fetch(new Request(`${url.origin}/remove/${deleting}`, { method: "POST" }));
    if (!removed.ok) return new Response("Unknown room", { status: 404 });
    await stub(deleting).fetch(new Request(`${url.origin}/delete/${deleting}`, { method: "POST" }));
    return new Response(null, { status: 204 });
  }
  if (request.method === "POST" && ["/api/host-session", "/api/rooms"].includes(path)) {
    if (!sameOrigin(request.headers.get("Origin"), url)) return new Response("Forbidden origin", { status: 403 });
    if (path === "/api/rooms") {
      if (!host) return new Response("Host session required", { status: 403 });
      const text = await request.text();
      if (text.length > 4096) return new Response("Too large", { status: 413 });
      const body = parseRoomRequest(text);
      if (typeof body === "string") return new Response(body, { status: 400 });
      return json({ id: await create(body.seats, body.permanent, body.name), ...body });
    }
    if (!attempts.allow(request.headers.get("CF-Connecting-IP") ?? "unknown")) return new Response("Too many attempts. Try again in a minute.", { status: 429 });
    if (Number(request.headers.get("Content-Length")) > 4096) return new Response("Too large", { status: 413 });
    const text = await request.text();
    if (text.length > 4096) return new Response("Too large", { status: 413 });
    let body: unknown;
    try { body = JSON.parse(text); } catch { return new Response("Invalid JSON", { status: 400 }); }
    if (typeof body !== "object" || body === null || !("passphrase" in body) || typeof body.passphrase !== "string") return new Response("Passphrase required", { status: 400 });
    if (secret && !await passphraseMatches(body.passphrase, secret)) return new Response("That passphrase isn't right.", { status: 403 });
    return new Response(null, { status: 204, headers: { "Set-Cookie": hostCookie(await hostToken(secret || "open"), url), "Cache-Control": "no-store" } });
  }
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  // The start screen picks the seat count. "/?seats=N" from a host creates the room directly.
  const startSeats = path === "/" && host ? parseSeats(url.searchParams.get("seats")) : null;
  if (startSeats !== null) {
    const id = await create(startSeats);
    url.searchParams.delete("seats"); // keep debug flags such as ?relay=1
    return new Response(null, { status: 302, headers: { Location: `/r/${id}${url.search}`, "Cache-Control": "no-store" } });
  }
  if (path === "/healthz") return json({ ok: true });
  // Lets the start screen skip the passphrase field for a remembered host.
  if (path === "/api/host-session") return json({ host });
  // The start screen lists the host's permanent rooms.
  if (path === "/api/rooms") return host ? index().fetch(new Request(`${url.origin}/list`)) : new Response("Host session required", { status: 403 });
  if (path === "/api/ice") {
    if (!host && !await exists(url.searchParams.get("room") ?? "")) return new Response("Invite or host session required", { status: 403 });
    return json(await cloudflareIce(env));
  }
  const peek = /^\/api\/rooms\/([^/]+)$/.exec(path);
  if (peek || path === "/ws") {
    const room = peek ? peek[1] : url.searchParams.get("room");
    if (!isRoomId(room)) return new Response("Unknown room", { status: 404 });
    if (path === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("WebSocket required", { status: 426 });
      const origin = request.headers.get("Origin");
      if (origin !== null) {
        try { if (new URL(origin).host !== url.host) return new Response("Forbidden", { status: 403 }); }
        catch { return new Response("Forbidden", { status: 403 }); }
      }
    }
    return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(request);
  }
  if (path.startsWith("/api/")) return new Response("Not found", { status: 404 });
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const response = await route(request, env);
    if (response.status === 101) return response;
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) headers.set(key, value);
    return new Response(request.method === "HEAD" ? null : response.body, { status: response.status, headers });
  },
};

/**
 * A kept board is split across values: the KV storage backend caps a value at 128 KiB (SQLite allows
 * 2 MB) and a board may reach MAX_BOARD_STATE_BYTES. "board:meta" says how many chunks to read.
 */
const BOARD_CHUNK_BYTES = 128 * 1024;
const BOARD_META = "board:meta";
const boardChunk = (i: number) => `board:${i}`;
type StoredBoardMeta = KeptBoardMeta & { chunks: number };
type KeptBoard = { board: Uint8Array; chunks: number };

/** Ephemeral state, like Node: ordinary accepted sockets prevent hibernation. */
export class Room {
  constructor(private readonly ctx: DurableObjectState) {}
  /** One room per object; its seat count lives in storage next to the expiry. */
  private seats = DEFAULT_SEATS;
  private permanent = false;
  /** The kept board as stored, mirrored once loaded so Rooms can read it synchronously. Undefined until then. */
  private kept: KeptBoard | null | undefined;
  private readonly boards: BoardKeeper = {
    keeps: () => this.permanent,
    restore: () => {
      if (!this.kept) return null;
      // Starting the room again is a visit: its 7 days start over.
      const meta: StoredBoardMeta = { ...keptBoardMeta(Date.now()), chunks: this.kept.chunks };
      void this.store(() => this.ctx.storage.put(BOARD_META, meta));
      return this.kept.board;
    },
    keep: (_id, board) => this.saveBoard(board),
    clear: () => this.saveBoard(null),
  };
  private readonly rooms = new Rooms({ capacityOf: () => this.seats, boards: this.boards });

  async alarm(): Promise<void> {
    if (await this.ctx.storage.get<boolean>("permanent")) { await this.expireBoard(); return; }
    if (this.sockets.size > 0) { await this.touch(); return; }
    const expiry = await this.ctx.storage.get<number>("expires");
    if (expiry && expiry > Date.now()) { await this.ctx.storage.setAlarm(expiry); return; }
    await this.ctx.storage.deleteAll();
  }

  /** Pushes the idle deadline back. A deleted room (no seats stored) stays deleted. */
  private async touch(): Promise<void> {
    if (await this.ctx.storage.get<number>("seats") === undefined) return;
    const expires = Date.now() + ROOM_IDLE_MS;
    await this.ctx.storage.put("expires", expires);
    await this.ctx.storage.setAlarm(expires);
  }
  /** Deletes the kept board once its 7 days are up. Rescheduled while the room is in use. */
  private async expireBoard(): Promise<void> {
    const meta = await this.ctx.storage.get<StoredBoardMeta>(BOARD_META);
    if (meta === undefined) return;
    if (this.sockets.size > 0) { await this.ctx.storage.setAlarm(Date.now() + KEPT_BOARD_MS); return; }
    if (keptBoardUsable(meta, Date.now())) { await this.ctx.storage.setAlarm(meta.visitedAt + KEPT_BOARD_MS); return; }
    this.kept = null;
    await this.store(() => this.deleteBoard());
  }

  /** Read the kept board into memory once. A stale, foreign or broken one is deleted, and the room starts empty. */
  private async loadBoard(): Promise<void> {
    if (this.kept !== undefined) return;
    const meta = await this.ctx.storage.get<StoredBoardMeta>(BOARD_META);
    let kept: KeptBoard | null = null;
    if (meta !== undefined && keptBoardUsable(meta, Date.now()) && Number.isSafeInteger(meta.chunks) && meta.chunks > 0 && meta.chunks <= 128) {
      const keys = Array.from({ length: meta.chunks }, (_, i) => boardChunk(i));
      const stored = await this.ctx.storage.get<Uint8Array>(keys);
      const parts = keys.map((key) => stored.get(key));
      if (parts.every((part) => part instanceof Uint8Array)) {
        const board = new Uint8Array(parts.reduce((n, part) => n + part!.byteLength, 0));
        let at = 0;
        for (const part of parts) { board.set(part!, at); at += part!.byteLength; }
        kept = { board, chunks: meta.chunks };
      }
    }
    // Another request may have loaded or saved it while this one waited on storage.
    if (this.kept !== undefined) return;
    this.kept = kept;
    if (!kept && meta !== undefined) await this.store(() => this.deleteBoard());
  }

  /** Mirror the change at once, then write it behind. */
  private saveBoard(board: Uint8Array | null): void {
    if (!board) {
      this.kept = null;
      void this.store(() => this.deleteBoard());
      return;
    }
    const chunks = Math.max(1, Math.ceil(board.byteLength / BOARD_CHUNK_BYTES));
    this.kept = { board, chunks };
    const meta: StoredBoardMeta = { ...keptBoardMeta(Date.now()), chunks };
    const entries: Record<string, unknown> = { [BOARD_META]: meta };
    for (let i = 0; i < chunks; i++) entries[boardChunk(i)] = board.slice(i * BOARD_CHUNK_BYTES, (i + 1) * BOARD_CHUNK_BYTES);
    void this.store(async () => {
      const old = await this.ctx.storage.list({ prefix: "board:" });
      await this.ctx.storage.put(entries);
      const extra = [...old.keys()].filter((key) => !(key in entries));
      if (extra.length > 0) await this.ctx.storage.delete(extra);
      await this.ctx.storage.setAlarm(meta.visitedAt + KEPT_BOARD_MS);
    });
  }

  private async deleteBoard(): Promise<void> {
    const keys = [...(await this.ctx.storage.list({ prefix: "board:" })).keys()];
    if (keys.length > 0) await this.ctx.storage.delete(keys);
  }

  /**
   * Board writes run one after another. A save lists, puts, then deletes; a clear started meanwhile
   * must not delete before that put lands, or the cleared board would come back.
   */
  private storing: Promise<void> = Promise.resolve();
  private store(write: () => Promise<unknown>): Promise<void> {
    const next = this.storing.then(write).then(
      () => undefined,
      // Never the board or the room id: both are private to the room.
      (err: unknown) => { console.error("couldn't save a kept board", err instanceof Error ? err.name : ""); },
    );
    this.storing = next;
    this.ctx.waitUntil(next);
    return next;
  }

  private readonly sockets = new Map<string, WebSocket>();
  /** When each connection last sent anything; clients ping every PING_INTERVAL_MS. */
  private readonly lastHeard = new Map<string, number>();
  private sweeper: ReturnType<typeof setInterval> | null = null;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const room = url.pathname === "/ws" ? url.searchParams.get("room") : url.pathname.split("/").at(-1);
    if (!isRoomId(room)) return new Response("Unknown room", { status: 404 });
    if (url.pathname.startsWith("/create/") && request.method === "POST") {
      this.seats = parseSeats(url.searchParams.get("seats")) ?? DEFAULT_SEATS;
      await this.ctx.storage.put("seats", this.seats);
      if (url.searchParams.get("permanent") === "1") {
        this.permanent = true;
        await this.ctx.storage.put("permanent", true);
        const name = cleanName(url.searchParams.get("name"));
        if (name) await this.ctx.storage.put("name", name);
      }
      await this.touch();
      return json({ id: room });
    }
    if (url.pathname.startsWith("/delete/") && request.method === "POST") {
      // People already inside keep their call; nobody new can join. Their board isn't kept any more.
      this.permanent = false;
      this.kept = null;
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
      return new Response(null, { status: 204 });
    }
    const expires = await this.ctx.storage.get<number>("expires");
    const permanent = (await this.ctx.storage.get<boolean>("permanent")) === true;
    this.permanent = permanent;
    this.seats = (await this.ctx.storage.get<number>("seats")) ?? DEFAULT_SEATS;
    if (!permanent && (!expires || (expires <= Date.now() && this.sockets.size === 0))) return new Response("Unknown room", { status: 404 });
    if (url.pathname !== "/ws") return json({ ...this.rooms.peek(room), permanent, name: (await this.ctx.storage.get<string>("name")) ?? null });
    if (permanent) await this.loadBoard();
    await this.touch();
    const pair = new WebSocketPair();
    const client = pair[0];
    const socket = pair[1];
    socket.accept();
    const conn = randomId(12);
    const session = new SignalingSession(this.rooms, conn, room);
    this.sockets.set(conn, socket);
    this.lastHeard.set(conn, Date.now());
    this.sweeper ??= setInterval(() => this.sweep(), PING_INTERVAL_MS / 2);
    const cleanup = (deliberate = false) => {
      if (this.sockets.get(conn) !== socket) return;
      this.sockets.delete(conn);
      this.forget(conn);
      this.ctx.waitUntil(this.touch());
      this.apply(this.rooms.leave(conn, deliberate));
    };
    socket.addEventListener("message", (event) => {
      // workerd still delivers frames that arrive after we close a socket (replaced, dropped, swept).
      // Acting on them would seat a member whose socket is gone, and nothing would ever remove it.
      if (this.sockets.get(conn) !== socket) return;
      this.lastHeard.set(conn, Date.now());
      this.apply(session.receive(event.data));
    });
    this.closers.set(conn, () => { cleanup(); try { socket.close(4000, "silent"); } catch { /* Already gone. */ } });
    socket.addEventListener("close", (event) => cleanup(isDeliberateLeave(event.code, event.reason)));
    socket.addEventListener("error", () => { cleanup(); socket.close(1011, "socket error"); });
    return new Response(null, { status: 101, webSocket: client });
  }

  private readonly closers = new Map<string, () => void>();

  /**
   * Workers can't send WebSocket pings, so a socket whose network vanished (VPN switch) never closes
   * here. Free the seat of any connection that stopped pinging; its close event may never come.
   */
  private sweep(): void {
    const cutoff = Date.now() - SILENT_DROP_MS;
    for (const [conn, heard] of this.lastHeard) {
      if (heard >= cutoff) continue;
      const close = this.closers.get(conn);
      this.forget(conn);
      close?.();
    }
    this.apply(this.rooms.sweep());
  }

  private forget(conn: string): void {
    this.lastHeard.delete(conn);
    this.closers.delete(conn);
    if (this.sockets.size === 0 && this.sweeper) { clearInterval(this.sweeper); this.sweeper = null; }
  }

  private apply(effects: Effect[]): void {
    applyEffects(effects, this.sockets, this.rooms, (conn) => this.forget(conn));
  }
}

/** The list of permanent rooms, so the start screen can show them. One instance, named "all". */
export class PermanentRooms {
  constructor(private readonly ctx: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const [, action, id] = url.pathname.split("/");
    if (action === "list") return json({ rooms: await this.list() });
    if (request.method !== "POST" || !isRoomId(id)) return new Response("Not found", { status: 404 });
    if (action === "add") {
      await this.ctx.storage.put(`room:${id}`, { seats: parseSeats(url.searchParams.get("seats")) ?? DEFAULT_SEATS, name: cleanName(url.searchParams.get("name")) });
      return new Response(null, { status: 204 });
    }
    if (action === "remove") return new Response(null, { status: await this.ctx.storage.delete(`room:${id}`) ? 204 : 404 });
    return new Response("Not found", { status: 404 });
  }

  private async list(): Promise<PermanentRoom[]> {
    const stored = await this.ctx.storage.list<{ seats: number; name: string | null }>({ prefix: "room:" });
    return parsePermanentRooms([...stored].map(([key, room]) => ({ id: key.slice(5) as RoomId, ...room })));
  }
}
