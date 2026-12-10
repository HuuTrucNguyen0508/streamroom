import { MAX_MESSAGE_BYTES, MAX_NON_BOARD_MESSAGE_BYTES, parseClientMessage, type RoomId } from "../shared/protocol.ts";
import { Rooms, type ConnId, type Effect } from "./rooms.ts";

/** Shared per-connection validation and dispatch for Bun and Durable Objects. */
export class SignalingSession {
  private windowStart = 0;
  private count = 0;

  private readonly rooms: Rooms;
  private readonly conn: ConnId;
  private readonly room: RoomId | undefined;

  constructor(rooms: Rooms, conn: ConnId, room?: RoomId) {
    this.rooms = rooms;
    this.conn = conn;
    this.room = room;
  }

  receive(raw: string | ArrayBuffer, now = Date.now()): Effect[] {
    if (now - this.windowStart > 1000) {
      this.windowStart = now;
      this.count = 0;
    }
    if (++this.count > 200) return [{ kind: "close", to: this.conn, reason: "rate limit" }];
    const bytes = typeof raw === "string" ? new TextEncoder().encode(raw).byteLength : raw.byteLength;
    if (bytes > MAX_MESSAGE_BYTES) {
      return [{ kind: "close", to: this.conn, reason: "message too large" }];
    }
    const msg = typeof raw === "string" ? parseClientMessage(raw) : null;
    if (msg?.t !== "board" && bytes > MAX_NON_BOARD_MESSAGE_BYTES) {
      return [{ kind: "close", to: this.conn, reason: "message too large" }];
    }
    if (!msg || (msg.t === "join" && this.room !== undefined && msg.room !== this.room)) {
      return [{ kind: "send", to: this.conn, msg: { t: "error", code: "bad_request", message: "Malformed message." } }];
    }
    switch (msg.t) {
      case "join": {
        const result = this.rooms.join(this.conn, msg.room, msg.name, msg.state, msg.resume, msg.keep === true, msg.boardWriter, msg.voter, msg.boardVersion ?? 1, msg.boardClear === true);
        if (result.ok) return result.effects;
        if (result.error === "removed") {
          return [...result.effects, { kind: "send", to: this.conn, msg: { t: "removed" } }, { kind: "send", to: this.conn, msg: { t: "error", code: "locked", message: "The host removed you from the room." } }];
        }
        const message = result.error === "full"
          ? "Every seat in this room is taken."
          : result.error === "locked"
            ? "The host locked this room."
            : "You're rejoining too fast.";
        return [...result.effects, { kind: "send", to: this.conn, msg: { t: "error", code: result.error, message } }];
      }
      case "signal": return this.rooms.signal(this.conn, msg.to, msg.data, msg.session);
      case "state": return this.rooms.updateState(this.conn, msg.state);
      case "lock": return this.rooms.setLocked(this.conn, msg.locked);
      case "board-clear": return this.rooms.clearBoard(this.conn);
      case "remove": return this.rooms.remove(this.conn, msg.id);
      case "chat": return this.rooms.chat(this.conn, msg.body);
      case "board": return this.rooms.board(this.conn, msg);
      case "ping": return [{ kind: "send", to: this.conn, msg: { t: "pong" } }];
    }
  }
}

export function closeCode(reason: string): number {
  return reason === "rate limit" ? 1008 : reason === "message too large" ? 1009 : reason === "board cleared" ? 1012 : 4000;
}

export interface EffectSocket {
  readonly readyState: number;
  send(data: string): number | void;
  close(code?: number, reason?: string): void;
}

const MAX_EFFECT_DEPTH = 32;

/**
 * Deliver room effects over Bun or Workers WebSockets. If a send is dropped (Bun returns 0 on
 * backpressure) or throws, close the socket so the client reconnects and resyncs via `joined`.
 */
export function applyEffects<S extends EffectSocket>(
  effects: Effect[],
  sockets: Map<ConnId, S>,
  rooms: Rooms,
  onDrop?: (conn: ConnId) => void,
  depth = 0,
): void {
  const dropped: { conn: ConnId; socket: S; reason: string }[] = [];
  const queueDrop = (conn: ConnId, socket: S, reason: string) => {
    sockets.delete(conn);
    dropped.push({ conn, socket, reason });
  };
  for (const effect of effects) {
    const socket = sockets.get(effect.to);
    if (!socket) continue;
    if (effect.kind === "close") {
      queueDrop(effect.to, socket, effect.reason);
    } else if (socket.readyState === 1) {
      let sent: number | void = 0;
      try { sent = socket.send(JSON.stringify(effect.msg)); } catch { sent = 0; }
      if (sent === 0) queueDrop(effect.to, socket, "backpressure");
    }
  }
  if (dropped.length === 0) return;
  const next: Effect[] = [];
  for (const { conn, socket, reason } of dropped) {
    onDrop?.(conn);
    // A half-open socket may refuse to close; the join that replaced it must still go out.
    try { socket.close(closeCode(reason), reason); } catch { /* Already dead. */ }
    next.push(...rooms.leave(conn));
  }
  if (next.length > 0 && depth < MAX_EFFECT_DEPTH) {
    applyEffects(next, sockets, rooms, onDrop, depth + 1);
  }
}
