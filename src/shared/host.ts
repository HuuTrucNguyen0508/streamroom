import { DEFAULT_SEATS, cleanName, isRoomId, parseSeats, type RoomId } from "./protocol.ts";
const encoder = new TextEncoder();
export const HOST_MAX_AGE = 90 * 24 * 3600;
export const ROOM_IDLE_MS = 3600 * 1000;

async function key(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}
/** Hash both inputs to fixed width before comparing, independent of passphrase length. */
export async function passphraseMatches(candidate: string, secret: string): Promise<boolean> {
  const [a, b] = await Promise.all([crypto.subtle.digest("SHA-256", encoder.encode(candidate)), crypto.subtle.digest("SHA-256", encoder.encode(secret))]);
  const aa = new Uint8Array(a), bb = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < aa.length; i++) diff |= aa[i]! ^ bb[i]!;
  return diff === 0;
}
export async function hostToken(secret: string, now = Date.now()): Promise<string> {
  const payload = `v1.${Math.floor(now / 1000) + HOST_MAX_AGE}`;
  return `${payload}.${hex(await crypto.subtle.sign("HMAC", await key(secret), encoder.encode(payload)))}`;
}
export async function isHost(cookie: string | null, secret: string, now = Date.now()): Promise<boolean> {
  if (!secret) return true;
  const token = cookie?.split(";").map((s) => s.trim()).find((s) => s.startsWith("sr_host="))?.slice(8);
  const match = /^v1\.(\d+)\.([a-f0-9]{64})$/.exec(token ?? "");
  if (!match || Number(match[1]) <= now / 1000 || Number(match[1]) > now / 1000 + HOST_MAX_AGE + 1) return false;
  const signature = Uint8Array.from(match[2]!.match(/../g)!, (s) => parseInt(s, 16));
  return crypto.subtle.verify("HMAC", await key(secret), signature, encoder.encode(`v1.${match[1]}`));
}
export function hostCookie(token: string, url: URL): string {
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return `sr_host=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${HOST_MAX_AGE}${local ? "" : "; Secure"}`;
}
export function sameOrigin(origin: string | null, url: URL): boolean {
  return origin === url.origin;
}
/** Per-process/isolate best effort throttle, bounded to avoid storing arbitrary IPs forever. */
export class HostAttempts {
  private readonly attempts = new Map<string, { count: number; until: number }>();
  allow(ip: string, now = Date.now()): boolean {
    for (const [key, value] of this.attempts) if (value.until <= now) this.attempts.delete(key);
    const entry = this.attempts.get(ip) ?? { count: 0, until: now + 60_000 };
    if (this.attempts.size >= 4096 && !this.attempts.has(ip)) return false;
    this.attempts.set(ip, entry);
    return ++entry.count <= 8;
  }
}
/** A room the host chose to keep: its link never expires. The name is optional, for telling rooms apart. */
export interface PermanentRoom { id: RoomId; seats: number; name: string | null }

/** Saved permanent rooms, dropping any entry that isn't a valid room. */
export function parsePermanentRooms(value: unknown): PermanentRoom[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || !("id" in entry) || !isRoomId(entry.id)) return [];
    const seats = "seats" in entry ? parseSeats(entry.seats) : null;
    return seats === null ? [] : [{ id: entry.id, seats, name: "name" in entry ? cleanName(entry.name) : null }];
  });
}

/** The optional body of POST /api/rooms: { seats?, permanent?, name? }. A string is the error to send back with a 400. */
export function parseRoomRequest(text: string): { seats: number; permanent: boolean; name: string | null } | string {
  if (!text.trim()) return { seats: DEFAULT_SEATS, permanent: false, name: null };
  let body: unknown;
  try { body = JSON.parse(text); } catch { return "Invalid JSON"; }
  if (typeof body !== "object" || body === null) return "Invalid JSON";
  const seats = "seats" in body ? parseSeats(body.seats) : DEFAULT_SEATS;
  if (seats === null) return "Seats must be a whole number from 2 to 10.";
  const permanent = "permanent" in body && body.permanent === true;
  // Only kept rooms are named: an ordinary room is gone within the hour.
  return { seats, permanent, name: permanent && "name" in body ? cleanName(body.name) : null };
}

export class RoomInvites {
  private readonly records = new Map<RoomId, { expires: number; seats: number; permanent: boolean; name: string | null }>();
  constructor(saved: PermanentRoom[] = []) {
    for (const room of saved) this.records.set(room.id, { expires: Infinity, seats: room.seats, permanent: true, name: room.name });
  }
  create(id: RoomId, seats = DEFAULT_SEATS, now = Date.now(), permanent = false, name: string | null = null): void {
    this.records.set(id, { expires: permanent ? Infinity : now + ROOM_IDLE_MS, seats, permanent, name: permanent ? name : null });
  }
  touch(id: RoomId, now = Date.now()): void {
    const record = this.records.get(id);
    if (record && !record.permanent) record.expires = now + ROOM_IDLE_MS;
  }
  seats(id: RoomId): number | undefined { return this.records.get(id)?.seats; }
  isPermanent(id: RoomId): boolean { return this.records.get(id)?.permanent ?? false; }
  name(id: RoomId): string | null { return this.records.get(id)?.name ?? null; }
  permanent(): PermanentRoom[] {
    return [...this.records].filter(([, r]) => r.permanent).map(([id, r]) => ({ id, seats: r.seats, name: r.name }));
  }
  /** Revokes the link. People already inside keep their call; nobody new can join. */
  remove(id: RoomId): boolean { return this.records.delete(id); }
  exists(id: RoomId, active = false, now = Date.now()): boolean {
    const expires = this.records.get(id)?.expires;
    if (expires === undefined) return false;
    if (active || expires > now) return true;
    this.records.delete(id);
    return false;
  }
  prune(active: (id: RoomId) => boolean): void { for (const id of this.records.keys()) this.exists(id, active(id)); }
}
