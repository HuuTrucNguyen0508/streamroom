import { DEFAULT_SEATS, PING_INTERVAL_MS, SILENT_DROP_MS, cleanName, isDeliberateLeave, isRoomId, newRoomId, parseSeats, randomId, type RoomId } from "../shared/protocol.ts";
import { Rooms, type Effect } from "../server/rooms.ts";
import { SignalingSession, closeCode } from "../server/signaling.ts";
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

/** Ephemeral state, like Node: ordinary accepted sockets prevent hibernation. */
export class Room {
  constructor(private readonly ctx: DurableObjectState) {}
  /** One room per object; its seat count lives in storage next to the expiry. */
  private seats = DEFAULT_SEATS;
  private readonly rooms = new Rooms({ capacityOf: () => this.seats });

  async alarm(): Promise<void> {
    if (await this.ctx.storage.get<boolean>("permanent")) return;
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
        await this.ctx.storage.put("permanent", true);
        const name = cleanName(url.searchParams.get("name"));
        if (name) await this.ctx.storage.put("name", name);
      }
      await this.touch();
      return json({ id: room });
    }
    if (url.pathname.startsWith("/delete/") && request.method === "POST") {
      // People already inside keep their call; nobody new can join.
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
      return new Response(null, { status: 204 });
    }
    const expires = await this.ctx.storage.get<number>("expires");
    const permanent = (await this.ctx.storage.get<boolean>("permanent")) === true;
    this.seats = (await this.ctx.storage.get<number>("seats")) ?? DEFAULT_SEATS;
    if (!permanent && (!expires || (expires <= Date.now() && this.sockets.size === 0))) return new Response("Unknown room", { status: 404 });
    if (url.pathname !== "/ws") return json({ ...this.rooms.peek(room), permanent, name: (await this.ctx.storage.get<string>("name")) ?? null });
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
  }

  private forget(conn: string): void {
    this.lastHeard.delete(conn);
    this.closers.delete(conn);
    if (this.sockets.size === 0 && this.sweeper) { clearInterval(this.sweeper); this.sweeper = null; }
  }

  private apply(effects: Effect[]): void {
    for (const effect of effects) {
      const socket = this.sockets.get(effect.to);
      if (!socket) continue;
      if (effect.kind === "close") {
        this.sockets.delete(effect.to);
        this.forget(effect.to);
        // A half-open socket may refuse to close; the join that replaced it must still go out.
        try { socket.close(closeCode(effect.reason), effect.reason); } catch { /* Already dead. */ }
        // Replaced connections were already removed by Rooms.join().
        this.apply(this.rooms.leave(effect.to));
      } else if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(effect.msg));
      }
    }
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
