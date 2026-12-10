// Pure, transport-agnostic room logic. No Bun APIs: this module is meant to move into a
// Cloudflare Durable Object unchanged. Every operation returns the messages to deliver
// ("effects"); the caller owns the sockets.

import * as Y from "yjs";
import {
  BOARD_BURST,
  BOARD_COMPACT_BURST,
  BOARD_COMPACT_BYTES,
  BOARD_COMPACT_GROWTH_BYTES,
  BOARD_COMPACT_POSITION,
  BOARD_COMPACT_REFILL_MS,
  BOARD_POSITION_RE,
  BOARD_PROTOCOL_VERSION,
  BOARD_REFILL_MS,
  BOARD_ROOM_BURST,
  BOARD_ROOM_REFILL_MS,
  BOARD_SPLIT_ID_RE,
  BOARD_SPLIT_TIMEOUT_MS,
  BOARD_TEXT_VER_RE,
  BOARD_TOKEN_BYTES,
  MAX_BOARD_ITEMS,
  MAX_BOARD_NEW_CLIENTS,
  MAX_BOARD_OWNERS,
  MAX_BOARD_POSITION,
  MAX_BOARD_SPLIT_PIECES,
  MAX_BOARD_STAGED_BYTES,
  MAX_BOARD_STATE_BYTES,
  MAX_BOARD_UPDATE_BYTES,
  MAX_BOARD_UPDATE_DELETE_RANGES,
  MAX_BOARD_UPDATE_STRUCTS,
  MAX_BOARD_WRITERS,
  MAX_ITEM_TEXT,
  MAX_NOTES,
  MAX_TEXT_ANCESTRY,
  boardUpdateCost,
  fromBase64,
  orderKey,
  toBase64,
} from "../shared/board.ts";
import {
  CHAT_HISTORY,
  CHAT_HISTORY_BYTES,
  DEFAULT_SEATS,
  MAX_NAME_LENGTH,
  RESUME_GRACE_MS,
  type ChatBody,
  type ChatEntry,
  type BoardRejection,
  type BoardReply,
  type BoardSettlement,
  type BoardSnapshot,
  type BoardUpdate,
  randomId,
  type JoinError,
  type MemberId,
  type MemberInfo,
  type MemberState,
  type RoomId,
  type RoomInfo,
  type RoomPeek,
  type ServerMessage,
  type SignalData,
} from "../shared/protocol.ts";
import { BALLOT_PREFIX, voterKey } from "../shared/votes.ts";
import { readPolls, voteChangeProblem, type PollRecord } from "./votes.ts";

/** Opaque handle the transport uses for one socket. */
export type ConnId = string;

export type Effect =
  | { kind: "send"; to: ConnId; msg: ServerMessage }
  | { kind: "close"; to: ConnId; reason: string };

interface Member {
  id: MemberId;
  conn: ConnId;
  name: string;
  state: MemberState;
  resume: string;
  /** New on every join; see MemberInfo.session. */
  session: string;
  /**
   * The token this member replaced a half-open presence with. If the `joined` carrying the new one
   * was lost, the client retries with this one; it may take this member's place, nothing more.
   */
  previousResume: string | null;
  buckets: Buckets;
  boardWriter: string;
  boardVersion: number;
  boardClear: boolean;
  /** The key this member's ballots are stored under, derived from the secret they joined with. */
  voter: string | null;
}

/** Tokens left, and when they were last topped up. */
interface Bucket {
  tokens: number;
  refilledAt: number;
}

/** Per-member rate limits. They outlive a drop, so reconnecting doesn't refill them. */
interface Buckets {
  chat: Bucket;
  board: Bucket;
}

/** Per-socket buckets. `join` stays on the socket so legitimate reconnects on new sockets stay open. */
interface ConnBuckets {
  join: Bucket;
  member?: Buckets;
}

interface Limit {
  burst: number;
  refillMs: number;
}

export const JOIN_BURST = 3;
export const JOIN_REFILL_MS = 2_000;

const LIMITS: Record<keyof Buckets, Limit> = {
  chat: { burst: 10, refillMs: 1000 },
  board: { burst: BOARD_BURST, refillMs: BOARD_REFILL_MS },
};
const JOIN_LIMIT: Limit = { burst: JOIN_BURST, refillMs: JOIN_REFILL_MS };
const ROOM_BOARD_LIMIT: Limit = { burst: BOARD_ROOM_BURST, refillMs: BOARD_ROOM_REFILL_MS };
const ROOM_COMPACT_LIMIT: Limit = { burst: BOARD_COMPACT_BURST, refillMs: BOARD_COMPACT_REFILL_MS };

function refill(bucket: Bucket, limit: Limit, now: number): void {
  const added = Math.floor((now - bucket.refilledAt) / limit.refillMs);
  if (added > 0) {
    bucket.tokens = Math.min(limit.burst, bucket.tokens + added);
    bucket.refilledAt = bucket.tokens === limit.burst ? now : bucket.refilledAt + added * limit.refillMs;
  }
}

/** Refills the bucket for the time passed and takes a token, if there is one. */
function take(bucket: Bucket, limit: Limit, now: number, cost = 1): boolean {
  refill(bucket, limit, now);
  if (bucket.tokens < cost) return false;
  bucket.tokens -= cost;
  return true;
}

function tighter(a: Bucket, b: Bucket, limit: Limit, now: number): Bucket {
  refill(a, limit, now);
  refill(b, limit, now);
  return a.tokens <= b.tokens ? a : b;
}

function fullBuckets(now: number): Buckets {
  return { chat: { tokens: LIMITS.chat.burst, refilledAt: now }, board: { tokens: LIMITS.board.burst, refilledAt: now } };
}

interface StagedSplit {
  id: string;
  generation: number;
  count: number;
  bytes: number;
  structs: number;
  pieces: { seq: number; bytes: Uint8Array }[];
  updatedAt: number;
}

interface Room {
  id: RoomId;
  /** Join order is host succession order. */
  members: Member[];
  hostId: MemberId | null;
  locked: boolean;
  revoked: Set<string>;
  /** Oldest first. Lives only as long as the room has members. */
  chat: { entry: ChatEntry; bytes: number }[];
  chatBytes: number;
  nextSeq: number;
  /** Tells this room apart from a later one at the same invite after it empties. */
  instance: string;
  /** The shared checklist and notes. Like chat, it lives only as long as the room has members, unless a BoardKeeper keeps it. */
  board: {
    encoded: Uint8Array;
    compactedBytes: number;
    generation: number;
    cleared: number;
    receipts: Map<string, BoardSettlement>;
    owners: Map<number, string>;
    staged: Map<string, StagedSplit>;
    ballotSeq: number;
    voterBallotRev: Map<string, number>;
    ballotRevEvicted: boolean;
    bucket: Bucket;
    compactBucket: Bucket;
  };
}

interface Departed {
  /** Every token that resumes this departure: the member's, and the one it replaced, if any. Spent together. */
  tokens: string[];
  /** Handed back to a live tab that reconnects within the grace and asks to keep it. */
  id: MemberId;
  /** Only into the same room: one that emptied and started again at this invite is new. */
  instance: string;
  /** They held host when they dropped; coming back under their id gives it back. */
  wasHost: boolean;
  /** True after an unclean drop: open-vote ballots stay until the resume grace expires. */
  away: boolean;
  voter: string | null;
  buckets: Buckets;
  roomId: RoomId;
  expiresAt: number;
}

/**
 * Lets a kept room's board outlive its members. Rooms never touches storage: it hands the transport a
 * compacted board when a kept room empties and asks for it back when the room starts again.
 */
export interface BoardKeeper {
  keeps(roomId: RoomId): boolean;
  /** The board this room left behind, or null. */
  restore(roomId: RoomId): Uint8Array | null;
  /** The room emptied. Null: the board is blank, so drop whatever is kept. */
  keep(roomId: RoomId, board: Uint8Array | null): void;
  /** A shared edit committed while the room was occupied. */
  changed?(roomId: RoomId): void;
  /** The host cleared the board for good. */
  clear(roomId: RoomId): void;
}

export interface RoomsOptions {
  /** Seats when a room has no recorded size. */
  maxMembers?: number;
  /** The seat count chosen when the room was created, if known. */
  capacityOf?: (roomId: RoomId) => number | undefined;
  /** How long a dropped member may come back through a locked door with its resume token. */
  resumeGraceMs?: number;
  now?: () => number;
  makeId?: (bytes: number) => string;
  boards?: BoardKeeper;
}

export type JoinOutcome = { ok: true; memberId: MemberId; effects: Effect[] } | { ok: false; error: JoinError | "slow_down" | "removed"; effects: Effect[] };

export class Rooms {
  private readonly rooms = new Map<RoomId, Room>();
  private readonly byConn = new Map<ConnId, { room: Room; member: Member }>();
  private readonly connBuckets = new Map<ConnId, ConnBuckets>();
  private readonly departed = new Map<string, Departed>();
  private readonly maxMembers: number;
  private readonly capacityOf: (roomId: RoomId) => number | undefined;
  private readonly resumeGraceMs: number;
  private readonly now: () => number;
  private readonly makeId: (bytes: number) => string;
  private readonly boards: BoardKeeper | undefined;

  constructor(opts: RoomsOptions = {}) {
    this.maxMembers = opts.maxMembers ?? DEFAULT_SEATS;
    this.capacityOf = opts.capacityOf ?? (() => undefined);
    this.resumeGraceMs = opts.resumeGraceMs ?? RESUME_GRACE_MS;
    this.now = opts.now ?? (() => Date.now());
    this.makeId = opts.makeId ?? randomId;
    this.boards = opts.boards;
  }

  get roomCount(): number {
    return this.rooms.size;
  }

  peek(roomId: RoomId): RoomPeek {
    const room = this.rooms.get(roomId);
    return { members: room?.members.length ?? 0, max: this.seats(roomId), locked: room?.locked ?? false };
  }

  private seats(roomId: RoomId): number {
    return this.capacityOf(roomId) ?? this.maxMembers;
  }

  info(roomId: RoomId): RoomInfo | null {
    const room = this.rooms.get(roomId);
    return room ? snapshot(room) : null;
  }

  memberOf(conn: ConnId): MemberId | null {
    return this.byConn.get(conn)?.member.id ?? null;
  }

  /**
   * Join a room, creating it if needed (rooms are created lazily: a valid 128-bit ID is the invite).
   * A resume token from an earlier session lets a reconnecting client replace its stale presence
   * and pass a lock it was already inside of. With `keep` (a live tab, not a reload), it gets its old
   * member id back, so friends' file cards and screen pins still point at it. Signals carry the
   * target's per-join session, so ones still on their way to the old presence are dropped.
   * `voterSecret` stays with the browser across tabs and reloads; ballots are keyed by a hash of it.
   */
  join(conn: ConnId, roomId: RoomId, name: string, state: MemberState, resume: string | null, keep = false, boardWriter = `:${conn}`, voterSecret?: string, boardVersion = BOARD_PROTOCOL_VERSION, boardClear = false): JoinOutcome {
    if (resume !== null && this.rooms.get(roomId)?.revoked.has(resume)) {
      return { ok: false, error: "removed", effects: [] };
    }
    const expired = this.pruneDeparted();
    const now = this.now();
    let connState = this.connBuckets.get(conn);
    if (!connState) {
      connState = { join: { tokens: JOIN_LIMIT.burst, refilledAt: now } };
      this.connBuckets.set(conn, connState);
    }
    if (!take(connState.join, JOIN_LIMIT, now)) return { ok: false, error: "slow_down", effects: expired };
    const effects: Effect[] = [...expired];
    const connBuckets = connState.member;
    if (this.byConn.has(conn)) effects.push(...this.leaveMember(conn));

    let room = this.rooms.get(roomId);
    let inheritHost = false;
    let mayPassLock = false;
    let buckets: Buckets | undefined;
    let keptId: MemberId | undefined;
    let replacedResume: string | null = null;
    let spendOnJoin: string | null = null;
    let departedId: MemberId | undefined;
    let previousVoter: string | null = null;

    if (resume !== null && room) {
      const stale = room.members.find((m) => m.resume === resume || m.previousResume === resume);
      if (stale) {
        // Half-open socket from the same client: drop the old presence first.
        previousVoter = stale.voter;
        buckets = stale.buckets;
        inheritHost = room.hostId === stale.id;
        mayPassLock = true;
        if (keep) keptId = stale.id;
        replacedResume = resume;
        effects.push({ kind: "close", to: stale.conn, reason: "replaced" });
        // Without keep the old id never comes back: friends drop its seat now, not after their grace.
        effects.push(...this.leave(stale.conn, !keep));
        // The token is spent: leaving filed it as departed, but it mustn't let anyone in again.
        this.spend(resume);
        // Leaving may have emptied and deleted the room, but this client is coming straight back.
        if (!this.rooms.has(roomId)) this.rooms.set(roomId, room);
      }
    }
    if (resume !== null && !mayPassLock) {
      const gone = this.departed.get(resume);
      if (gone && gone.roomId === roomId) {
        // Only back into the same room: one that emptied and started again at this invite is new,
        // so its lock holds and its chat seqs and member ids start over.
        const sameRoom = room !== undefined && room.instance === gone.instance;
        mayPassLock = sameRoom;
        buckets = gone.buckets;
        if (sameRoom) {
          departedId = gone.id;
          previousVoter = gone.voter;
          // Like a half-open socket's replacement: a host whose drop handed host on takes it back.
          if (keep) { keptId = gone.id; inheritHost = gone.wasHost; }
        }
        // If the `joined` for this rejoin is lost, the client retries with the same token.
        replacedResume = resume;
        // Spent only once the join gets in: a full room mustn't cost the friend their place.
        spendOnJoin = resume;
      }
    }

    if (room) {
      if (room.members.length >= this.seats(roomId)) return { ok: false, error: "full", effects };
      if (room.locked && !mayPassLock) return { ok: false, error: "locked", effects };
    } else {
      const kept = this.restoreBoard(roomId);
      room = {
        id: roomId, members: [], hostId: null, locked: false, revoked: new Set(), chat: [], chatBytes: 0, nextSeq: 1, instance: this.makeId(9),
        board: {
          encoded: kept?.encoded ?? Uint8Array.of(0, 0), compactedBytes: kept?.encoded.byteLength ?? 0, generation: 0, cleared: 0,
          // Nobody may write as the restored board's author, like after a compaction.
          receipts: new Map(), owners: kept ? new Map([[kept.client, ""]]) : new Map(), staged: new Map(),
          ballotSeq: 0, voterBallotRev: new Map(), ballotRevEvicted: false,
          bucket: { tokens: ROOM_BOARD_LIMIT.burst, refilledAt: now },
          compactBucket: { tokens: ROOM_COMPACT_LIMIT.burst, refilledAt: now },
        },
      };
      this.rooms.set(roomId, room);
    }
    if (spendOnJoin !== null) this.spend(spendOnJoin);

    const id = keptId !== undefined && !room.members.some((m) => m.id === keptId) ? keptId : (this.makeId(9) as MemberId);
    if (departedId !== undefined && departedId !== id && !room.members.some((m) => m.id === departedId)) {
      // Friends were told it only dropped; it rejoined under a new id, so the old one is gone for good.
      for (const other of room.members) effects.push({ kind: "send", to: other.conn, msg: { t: "member-left", id: departedId, gone: true } });
    }
    if (connBuckets) {
      buckets = buckets
        ? {
            chat: tighter(buckets.chat, connBuckets.chat, LIMITS.chat, now),
            board: tighter(buckets.board, connBuckets.board, LIMITS.board, now),
          }
        : connBuckets;
    }
    const memberBuckets = buckets ?? fullBuckets(now);
    connState.member = memberBuckets;
    const member: Member = {
      id, conn, name, state, resume: this.makeId(18), session: this.makeId(9), previousResume: replacedResume, buckets: memberBuckets, boardWriter, boardVersion, boardClear,
      voter: voterSecret === undefined ? null : voterKey(roomId, voterSecret),
    };
    for (const other of room.members) {
      effects.push({ kind: "send", to: other.conn, msg: { t: "member-joined", member: publicInfo(member) } });
    }
    room.members.push(member);
    this.byConn.set(conn, { room, member });

    if (room.hostId === null || inheritHost) {
      const hostChanged = room.hostId !== member.id;
      room.hostId = member.id;
      if (hostChanged && room.members.length > 1) effects.push(...this.broadcastRoom(room, member.id));
    }
    if (previousVoter !== null && previousVoter !== member.voter) {
      effects.push(...this.withdrawOpenBallots(room, [previousVoter], now, conn));
    }

    const rev = ballotRevOf(room.board, member.voter);
    effects.push({ kind: "send", to: conn, msg: {
      t: "joined", you: member.id, resume: member.resume, room: snapshot(room), chat: room.chat.map((c) => c.entry),
      board: toBase64(room.board.encoded),
      boardEpoch: !boardClear && room.board.cleared > 0 ? `${room.instance}/${room.board.cleared}` : room.instance,
      boardGeneration: room.board.generation, boardSettled: room.board.receipts.get(boardWriter) ?? null,
      boardSplitStaging: true,
      ...(this.boards?.keeps(roomId) ? { boardCleared: room.board.cleared } : {}),
      ...(rev !== undefined ? { boardBallotRev: rev } : {}),
    } });
    return { ok: true, memberId: member.id, effects };
  }

  /** Socket closed or member left. Passes host to the longest-present member; deletes empty rooms. */
  leave(conn: ConnId, deliberate = false): Effect[] {
    this.connBuckets.delete(conn);
    return [...this.pruneDeparted(), ...this.leaveMember(conn, deliberate)];
  }

  /** Expire away departures whose resume grace ended and withdraw their open-vote ballots. */
  sweep(): Effect[] {
    const now = this.now();
    for (const room of this.rooms.values()) pruneStagedSplits(room.board.staged, now);
    return this.pruneDeparted();
  }

  private leaveMember(conn: ConnId, deliberate = false): Effect[] {
    const entry = this.byConn.get(conn);
    if (!entry) return [];
    const { room, member } = entry;
    this.byConn.delete(conn);
    room.members = room.members.filter((m) => m !== member);
    if (!room.members.some((m) => m.boardWriter === member.boardWriter)) room.board.staged.delete(member.boardWriter);
    const wasHost = room.hostId === member.id;
    const now = this.now();
    // A client whose `joined` was lost still holds the previous token, so it resumes this departure too.
    const tokens = member.previousResume ? [member.resume, member.previousResume] : [member.resume];
    // When hosts drop one after another, host goes back to the first of them, whoever returns first.
    const claimed = [...this.departed.values()].some((d) => d.wasHost && d.roomId === room.id && d.instance === room.instance && d.expiresAt > now);
    const record: Departed = {
      tokens, id: member.id, instance: room.instance, wasHost: wasHost && !deliberate && !claimed,
      away: !deliberate, voter: member.voter, buckets: member.buckets, roomId: room.id, expiresAt: now + this.resumeGraceMs,
    };
    for (const token of tokens) this.departed.set(token, record);

    if (room.members.length === 0) {
      this.rooms.delete(room.id);
      this.keepBoard(room);
      return [];
    }
    const effects: Effect[] = room.members.map((m) => ({ kind: "send", to: m.conn, msg: { t: "member-left", id: member.id, ...(deliberate ? { gone: true as const } : {}) } }));
    if (wasHost) {
      room.hostId = room.members[0]!.id;
      effects.push(...this.broadcastRoom(room));
    }
    if (deliberate && member.voter !== null) {
      effects.push(...this.withdrawOpenBallots(room, [member.voter], now));
    }
    return effects;
  }

  /** Use up a departure, under every token that names it. */
  private spend(token: string): void {
    for (const t of this.departed.get(token)?.tokens ?? [token]) this.departed.delete(t);
  }

  setLocked(conn: ConnId, locked: boolean): Effect[] {
    const entry = this.byConn.get(conn);
    if (!entry) return [notJoined(conn)];
    const { room, member } = entry;
    if (room.hostId !== member.id) {
      return [{ kind: "send", to: conn, msg: { t: "error", code: "not_host", message: "Only the host can lock the room." } }];
    }
    if (room.locked === locked) return [];
    room.locked = locked;
    return this.broadcastRoom(room);
  }

  /** The host empties the board for everyone. In a kept room, what was kept goes too. */
  clearBoard(conn: ConnId): Effect[] {
    const entry = this.byConn.get(conn);
    if (!entry) return [notJoined(conn)];
    const { room, member } = entry;
    if (room.hostId !== member.id) {
      return [{ kind: "send", to: conn, msg: { t: "error", code: "not_host", message: "Only the host can clear the board." } }];
    }
    if (!this.boards?.keeps(room.id)) {
      return [{ kind: "send", to: conn, msg: { t: "error", code: "bad_request", message: "Only kept boards can be cleared." } }];
    }
    try {
      this.boards.clear(room.id);
    } catch {
      return [{ kind: "send", to: conn, msg: { t: "error", code: "board_clear_failed", message: "Couldn't clear the board. Try again." } }];
    }

    const { board } = room;
    board.encoded = Uint8Array.of(0, 0);
    board.compactedBytes = 0;
    board.owners.clear();
    board.staged.clear();
    board.receipts.clear();
    board.voterBallotRev.clear();
    board.ballotSeq = 0;
    board.ballotRevEvicted = false;
    const generation = ++board.generation;
    board.cleared = generation;
    const update = toBase64(board.encoded);
    return room.members.map((m): Effect => {
      // Older clients replay unsent edits across generations. Their next join resets the board epoch.
      if (!m.boardClear) return { kind: "close", to: m.conn, reason: "board cleared" };
      return { kind: "send", to: m.conn, msg: {
        t: "board-snapshot", board: update, generation, cleared: generation, settled: null,
        ...(m.voter !== null ? { ballotRev: 0 } : {}),
      } };
    });
  }

  /** Hand every occupied kept room's board to the keeper now. */
  keepBoards(): void {
    for (const room of this.rooms.values()) this.keepBoard(room);
  }

  private keepBoard(room: Room): void {
    try {
      if (this.boards?.keeps(room.id)) this.boards.keep(room.id, boardToKeep(room.board.encoded));
    } catch {
      // Storage failed: the room still works, its board just won't come back.
    }
  }

  private restoreBoard(roomId: RoomId): { encoded: Uint8Array; client: number } | null {
    try {
      if (!this.boards?.keeps(roomId)) return null;
      const bytes = this.boards.restore(roomId);
      if (!bytes) return null;
      const board = restoredBoard(bytes);
      if (!board) this.boards.clear(roomId);
      return board;
    } catch {
      return null;
    }
  }

  /**
   * The host takes someone out: a Leave on their behalf, so no resume grace and no seat left behind.
   * Someone already away is dropped from the grace too. Their token can't bring them back.
   */
  remove(conn: ConnId, id: MemberId): Effect[] {
    const entry = this.byConn.get(conn);
    if (!entry) return [notJoined(conn)];
    const { room, member } = entry;
    if (room.hostId !== member.id) {
      return [{ kind: "send", to: conn, msg: { t: "error", code: "not_host", message: "Only the host can remove someone." } }];
    }
    if (id === member.id) return [];
    const now = this.now();
    const target = room.members.find((m) => m.id === id);
    if (target) {
      const effects: Effect[] = [
        { kind: "send", to: target.conn, msg: { t: "removed" } },
        ...this.leaveMember(target.conn, true),
        { kind: "close", to: target.conn, reason: "removed" },
      ];
      revoke(room, target.resume);
      if (target.previousResume !== null) revoke(room, target.previousResume);
      this.spend(target.resume);
      return effects;
    }
    // Gone from the room but still able to resume: a dropped link, or a reload that raced this request.
    const departed = [...this.departed.values()].find((d) => d.id === id && d.roomId === room.id && d.instance === room.instance && d.expiresAt > now);
    if (!departed) return [];
    if (departed.wasHost) {
      return [{ kind: "send", to: conn, msg: { t: "error", code: "not_host", message: "They're the host. The room goes back to them if they return." } }];
    }
    for (const token of departed.tokens) {
      revoke(room, token);
      this.departed.delete(token);
    }
    // A deliberate leave already told everyone they're gone and withdrew their ballots.
    if (!departed.away) return [];
    const effects: Effect[] = room.members.map((m) => ({ kind: "send", to: m.conn, msg: { t: "member-left", id, gone: true } }));
    if (departed.voter !== null) effects.push(...this.withdrawOpenBallots(room, [departed.voter], now));
    return effects;
  }

  updateState(conn: ConnId, state: MemberState): Effect[] {
    const entry = this.byConn.get(conn);
    if (!entry) return [notJoined(conn)];
    entry.member.state = state;
    return entry.room.members
      .filter((m) => m !== entry.member)
      .map((m) => ({ kind: "send", to: m.conn, msg: { t: "member-state", id: entry.member.id, state } }));
  }

  /**
   * Relay WebRTC signaling only between members of the same room. A signal naming an earlier session
   * of the target (it reconnected) is dropped. Older clients name none; theirs are relayed as before,
   * which leaves them the old race with a kept id until they reload.
   */
  signal(conn: ConnId, to: MemberId, data: SignalData, session?: string): Effect[] {
    const entry = this.byConn.get(conn);
    if (!entry) return [notJoined(conn)];
    const target = entry.room.members.find((m) => m.id === to);
    if (!target || target === entry.member) return [];
    if (session !== undefined && session !== target.session) return [];
    return [{ kind: "send", to: target.conn, msg: { t: "signal", from: entry.member.id, data } }];
  }

  /** Stamp a chat message and send it to everyone, the sender included: the echo is its confirmation. */
  chat(conn: ConnId, body: ChatBody): Effect[] {
    const entry = this.byConn.get(conn);
    if (!entry) return [notJoined(conn)];
    const { room, member } = entry;
    const now = this.now();
    if (!take(member.buckets.chat, LIMITS.chat, now)) {
      return [{ kind: "send", to: conn, msg: { t: "error", code: "slow_down", message: "You're sending messages too fast." } }];
    }
    const chat: ChatEntry = { seq: room.nextSeq++, from: member.id, name: member.name, at: now, body };
    const bytes = new TextEncoder().encode(JSON.stringify(chat)).byteLength;
    room.chat.push({ entry: chat, bytes });
    room.chatBytes += bytes;
    while (room.chat.length > CHAT_HISTORY || room.chatBytes > CHAT_HISTORY_BYTES) room.chatBytes -= room.chat.shift()!.bytes;
    return room.members.map((m) => ({ kind: "send", to: m.conn, msg: { t: "chat", entry: chat } }));
  }

  /** Validate against a copy, then commit the entire batch or keep the current board. */
  board(conn: ConnId, { seq, generation, update, split }: BoardUpdate): Effect[] {
    const expired = this.pruneDeparted();
    const entry = this.byConn.get(conn);
    if (!entry) return [...expired, notJoined(conn)];
    const { room, member } = entry;
    const { board } = room;
    const { receipts } = board;
    const writer = member.boardWriter;
    const reply = (msg: BoardReply): Effect[] => [...expired, { kind: "send", to: conn, msg }];
    const snapshot = (): BoardSnapshot => {
      const rev = ballotRevOf(board, member.voter);
      return {
        board: toBase64(board.encoded), generation: board.generation, settled: receipts.get(writer) ?? null,
        ...(board.cleared > 0 ? { cleared: board.cleared } : {}),
        ...(rev !== undefined ? { ballotRev: rev } : {}),
      };
    };
    const okReply = (): BoardReply => {
      const rev = ballotRevOf(board, member.voter);
      return rev !== undefined && rev > 0
        ? { t: "board-reply", seq, code: "ok", ballotRev: rev }
        : { t: "board-reply", seq, code: "ok" };
    };
    const remember = (settlement: BoardSettlement): void => {
      receipts.delete(writer);
      receipts.set(writer, settlement);
      if (receipts.size > MAX_BOARD_WRITERS) {
        const oldest = receipts.keys().next();
        if (!oldest.done) receipts.delete(oldest.value);
      }
    };
    const now = this.now();
    pruneStagedSplits(board.staged, now);
    const receipt = receipts.get(writer);
    if (receipt) remember(receipt);
    const match = receipt?.seq === seq && receipt.generation === generation ? receipt : null;
    const sameGeneration = generation === board.generation;
    const existingStage = board.staged.get(writer);
    const lastStagedSeq = existingStage?.pieces.at(-1)?.seq ?? 0;
    const validSplit = split === undefined || (
      BOARD_SPLIT_ID_RE.test(split.id)
      && Number.isSafeInteger(split.index) && split.index >= 0
      && Number.isSafeInteger(split.count) && split.count >= 2 && split.count <= MAX_BOARD_SPLIT_PIECES
      && split.index < split.count
    );
    const stagedDuplicate = sameGeneration && validSplit && split !== undefined && existingStage !== undefined
      && existingStage.id === split.id
      && existingStage.generation === generation
      && existingStage.count === split.count
      && split.index < existingStage.pieces.length
      && existingStage.pieces[split.index]?.seq === seq;
    const stagedNext = sameGeneration && validSplit && split !== undefined && existingStage !== undefined
      && existingStage.id === split.id
      && existingStage.generation === generation
      && existingStage.count === split.count
      && split.index === existingStage.pieces.length
      && seq > lastStagedSeq;
    const duplicateOk = sameGeneration && match?.code === "ok";
    const replay = !sameGeneration || seq <= (receipt?.seq ?? 0);
    const outdated = !duplicateOk && !replay && member.boardVersion < BOARD_PROTOCOL_VERSION;
    const missingStage = sameGeneration && !replay && !outdated && validSplit && split !== undefined && split.index > 0 && !existingStage;
    const snapshotCost = Math.max(1, Math.ceil(board.encoded.byteLength / BOARD_TOKEN_BYTES));
    const cost = duplicateOk || stagedDuplicate
      ? 1
      : replay || outdated || missingStage
        ? snapshotCost
        : boardUpdateCost(update);
    refill(member.buckets.board, LIMITS.board, now);
    refill(board.bucket, ROOM_BOARD_LIMIT, now);
    if (member.buckets.board.tokens < cost || board.bucket.tokens < cost) {
      if (stagedDuplicate || stagedNext) existingStage!.updatedAt = now;
      return reply({ t: "board-reply", seq, code: "board_slow_down" });
    }
    member.buckets.board.tokens -= cost;
    board.bucket.tokens -= cost;
    if (stagedDuplicate) {
      existingStage!.updatedAt = now;
      return reply({ t: "board-reply", seq, code: "ok" });
    }
    if (duplicateOk) {
      return reply(okReply());
    }
    if (match && match.code !== "ok") {
      return reply({ t: "board-reply", seq, code: match.code, message: match.message, ...snapshot() });
    }
    if (replay) return reply({ t: "board-reply", seq, code: "board_stale", ...snapshot() });

    const refuse = (problem: BoardRejection): Effect[] => {
      board.staged.delete(writer);
      remember({ seq, generation, ...problem });
      return reply({ t: "board-reply", seq, ...problem, ...snapshot() });
    };
    if (outdated) {
      return refuse({ code: "board_upgrade", message: "Refresh the page to keep editing the board." });
    }
    if (missingStage) return reply({ t: "board-reply", seq, code: "board_stale", ...snapshot() });
    if (!validSplit || (existingStage !== undefined && seq <= lastStagedSeq)) {
      return refuse({ code: "board_invalid", message: "The board couldn't read that change." });
    }
    const bytes = fromBase64(update);
    const decoded = bytes ? decodeAllowedUpdate(bytes, board.owners, writer) : null;
    if (!bytes || !decoded) {
      return refuse({ code: "board_invalid", message: "The board couldn't read that change." });
    }

    let batchBytes: Uint8Array[] = [bytes];
    let batchDecoded: ReturnType<typeof Y.decodeUpdate>[] = [decoded];
    let staged: StagedSplit | undefined;
    if (split !== undefined) {
      if (split.index === 0) {
        let roomStagedBytes = 0;
        for (const [w, s] of board.staged) if (w !== writer) roomStagedBytes += s.bytes;
        if (roomStagedBytes + bytes.byteLength > MAX_BOARD_STAGED_BYTES) {
          return reply({ t: "board-reply", seq, code: "board_slow_down" });
        }
        board.staged.set(writer, {
          id: split.id,
          generation,
          count: split.count,
          bytes: bytes.byteLength,
          structs: decoded.structs.length,
          pieces: [{ seq, bytes }],
          updatedAt: now,
        });
        return reply({ t: "board-reply", seq, code: "ok" });
      }
      staged = existingStage;
      if (!staged
        || staged.id !== split.id
        || staged.generation !== generation
        || staged.count !== split.count
        || staged.pieces.length !== split.index
        || staged.bytes + bytes.byteLength > MAX_BOARD_UPDATE_BYTES
        || staged.structs + decoded.structs.length > MAX_BOARD_UPDATE_STRUCTS) {
        return refuse({ code: "board_invalid", message: "The board couldn't read that change." });
      }
      if (split.index < split.count - 1) {
        let roomStagedBytes = 0;
        for (const s of board.staged.values()) roomStagedBytes += s.bytes;
        if (roomStagedBytes + bytes.byteLength > MAX_BOARD_STAGED_BYTES) {
          staged.updatedAt = now;
          return reply({ t: "board-reply", seq, code: "board_slow_down" });
        }
        staged.pieces.push({ seq, bytes });
        staged.bytes += bytes.byteLength;
        staged.structs += decoded.structs.length;
        staged.updatedAt = now;
        return reply({ t: "board-reply", seq, code: "ok" });
      }
      batchBytes = [...staged.pieces.map((p) => p.bytes), bytes];
      batchDecoded = [...staged.pieces.map((p) => Y.decodeUpdate(p.bytes)), decoded];
    } else {
      board.staged.delete(writer);
    }

    const candidate = applied(board.encoded, batchBytes);
    if (candidate === null) return refuse({ code: "board_invalid", message: "The board couldn't read that change." });
    const { doc: next, grown, polls, before, beforeItems } = candidate;
    try {
      const introduced: number[] = [];
      for (const client of grown) {
        const owner = board.owners.get(client);
        if (owner !== undefined && owner !== writer) return refuse({ code: "board_invalid", message: "The board couldn't read that change." });
        if (owner === undefined) introduced.push(client);
      }
      if (introduced.length > MAX_BOARD_NEW_CLIENTS) return refuse({ code: "board_invalid", message: "The board couldn't read that change." });
      for (const partDecoded of batchDecoded) {
        const deletedTarget = deletedTargetAfterApply(next, partDecoded, before);
        if (deletedTarget === "vote") return refuse({ code: "board_invalid", message: "That vote was removed." });
        if (deletedTarget === "item") return refuse({ code: "board_invalid", message: "That checklist item was removed." });
      }
      const checked = boardCheck(next, polls, { key: member.voter, name: member.name, host: room.hostId === member.id });
      if (checked.problem) return refuse(checked.problem);
      const followUp = stripMismatchedTextVersions(next, beforeItems, before);
      let encoded = Y.encodeStateAsUpdate(next);
      let compactClient: number | null = null;
      const items = next.getArray<Y.Map<unknown>>("items");
      const sizeTrigger = Math.max(BOARD_COMPACT_BYTES, board.compactedBytes + BOARD_COMPACT_GROWTH_BYTES);
      const compact = encoded.byteLength >= sizeTrigger
        || encoded.byteLength > MAX_BOARD_STATE_BYTES
        || items.toArray().some((item) => String(item.get("pos")).length >= BOARD_COMPACT_POSITION)
        || board.owners.size + introduced.length > MAX_BOARD_OWNERS;
      if (compact) {
        if (!take(board.compactBucket, ROOM_COMPACT_LIMIT, now)) {
          if (staged) staged.updatedAt = now;
          return reply({ t: "board-reply", seq, code: "board_slow_down" });
        }
        ({ encoded, client: compactClient } = compactBoard(next));
      }
      if (encoded.byteLength > MAX_BOARD_STATE_BYTES) return refuse({ code: "board_full", message: "The board has reached its storage limit." });
      board.encoded = encoded;
      board.staged.delete(writer);
      if (member.voter !== null && voterBallotsChanged(polls, checked.polls, member.voter)) {
        bumpBallotRev(board, member.voter);
      }
      if (compactClient !== null) {
        board.owners = new Map([[compactClient, ""]]);
        board.compactedBytes = encoded.byteLength;
      } else for (const client of introduced) board.owners.set(client, writer);
      remember({ seq, generation, code: "ok" });
      this.boards?.changed?.(room.id);
      if (compact) {
        board.staged.clear();
        const generation = ++board.generation;
        const update = toBase64(encoded);
        return [
          ...expired,
          ...room.members.map((m): Effect => {
            const rev = ballotRevOf(board, m.voter);
            return {
              kind: "send", to: m.conn,
              msg: {
                t: "board-snapshot", board: update, generation, settled: receipts.get(m.boardWriter) ?? null,
                ...(board.cleared > 0 ? { cleared: board.cleared } : {}),
                ...(rev !== undefined ? { ballotRev: rev } : {}),
              },
            };
          }),
        ];
      }
      const relay = batchBytes.length > 1 || followUp
        ? toBase64(Y.mergeUpdates(followUp ? [...batchBytes, followUp] : batchBytes))
        : update;
      return [
        ...expired,
        ...room.members.filter((m) => m !== member).map((m): Effect => ({ kind: "send", to: m.conn, msg: { t: "board", update: relay } })),
        ...(followUp ? [{ kind: "send", to: conn, msg: { t: "board", update: toBase64(followUp) } } satisfies Effect] : []),
        { kind: "send", to: conn, msg: okReply() },
      ];
    } finally {
      next.destroy();
    }
  }

  private broadcastRoom(room: Room, except?: MemberId): Effect[] {
    return room.members
      .filter((m) => m.id !== except)
      .map((m) => ({ kind: "send", to: m.conn, msg: { t: "room", hostId: room.hostId, locked: room.locked } }));
  }

  private pruneDeparted(): Effect[] {
    const now = this.now();
    const expired = new Map<Room, Set<string>>();
    for (const [token, d] of this.departed) {
      if (d.expiresAt > now) continue;
      this.departed.delete(token);
      if (!d.away || d.voter === null) continue;
      const room = this.rooms.get(d.roomId);
      if (!room || room.instance !== d.instance) continue;
      const voters = expired.get(room) ?? new Set<string>();
      voters.add(d.voter);
      expired.set(room, voters);
    }
    const effects: Effect[] = [];
    for (const [room, voters] of expired) effects.push(...this.withdrawOpenBallots(room, voters, now));
    return effects;
  }

  private voterActive(room: Room, voter: string, now: number): boolean {
    if (room.members.some((m) => m.voter === voter)) return true;
    for (const d of this.departed.values()) {
      if (d.away && d.roomId === room.id && d.instance === room.instance && d.voter === voter && d.expiresAt > now) return true;
    }
    return false;
  }

  /** Remove departed voters' ballots from open votes as a server-authored DeleteSet update. */
  private withdrawOpenBallots(room: Room, candidates: Iterable<string>, now: number, except?: ConnId): Effect[] {
    if (room.members.length === 0) return [];
    const gone: string[] = [];
    for (const voter of candidates) if (!this.voterActive(room, voter, now)) gone.push(voter);
    if (gone.length === 0) return [];
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, room.board.encoded);
      let delta: Uint8Array | undefined;
      const capture = (u: Uint8Array) => { delta = u; };
      doc.on("update", capture);
      const withdrawn = new Set<string>();
      doc.transact(() => {
        for (const map of doc.getArray<unknown>("votes").toArray()) {
          if (!(map instanceof Y.Map) || map.get("closed") === true) continue;
          for (const voter of gone) {
            const key = BALLOT_PREFIX + voter;
            if (map.has(key)) {
              map.delete(key);
              withdrawn.add(voter);
            }
          }
        }
      });
      doc.off("update", capture);
      if (!delta) return [];
      for (const voter of withdrawn) bumpBallotRev(room.board, voter);
      room.board.encoded = Y.encodeStateAsUpdate(doc);
      this.boards?.changed?.(room.id);
      const update = toBase64(delta);
      return room.members
        .filter((m) => m.conn !== except)
        .map((m): Effect => ({ kind: "send", to: m.conn, msg: { t: "board", update } }));
    } finally {
      doc.destroy();
    }
  }
}

function boardStructureProblem(doc: Y.Doc): BoardRejection | null {
  const invalid = { code: "board_invalid", message: "The board couldn't apply that change." } as const;
  const full = (message: string): BoardRejection => ({ code: "board_full", message });
  if (doc.store.pendingStructs || doc.store.pendingDs) return invalid;
  for (const root of doc.share.keys()) if (root !== "items" && root !== "notes" && root !== "votes") return invalid;

  // Root types are inferred on the receiver, so also check the kinds of data they contain.
  const items = doc.getArray<unknown>("items");
  const notes = doc.getText("notes");
  if (items._map.size > 0 || notes._map.size > 0) return invalid;
  for (let part = notes._start; part; part = part.right) {
    if (!part.deleted && !(part.content instanceof Y.ContentString)) return invalid;
  }
  if (items.length > MAX_BOARD_ITEMS) return full(`The checklist holds up to ${MAX_BOARD_ITEMS} items.`);
  if (notes.length > MAX_NOTES) return full(`Notes hold up to ${MAX_NOTES.toLocaleString("en")} characters.`);

  const ids = new Set<string>();
  const isName = (name: unknown): name is string => typeof name === "string" && name.length <= MAX_NAME_LENGTH;
  for (let part = items._start; part; part = part.right) {
    if (part.deleted) continue;
    if (!(part.content instanceof Y.ContentType)) return invalid;
    const item = part.content.type;
    if (!(item instanceof Y.Map) || item._start !== null) return invalid;
    const hasTv = item.has("tv") || item.has("tvBase");
    if (item.size !== (hasTv ? 8 : 6)) return invalid;
    const id: unknown = item.get("id");
    const text: unknown = item.get("text");
    const pos: unknown = item.get("pos");
    const by: unknown = item.get("by");
    const doneBy: unknown = item.get("doneBy");
    if (typeof id !== "string" || id.length === 0 || id.length > 64 || ids.has(id)) return invalid;
    if (typeof text !== "string" || /[\r\n\t]/.test(text) || typeof item.get("done") !== "boolean") return invalid;
    if (!isName(by) || (doneBy !== null && !isName(doneBy))) return invalid;
    const validPosition = typeof pos === "string"
      ? pos.length <= MAX_BOARD_POSITION && BOARD_POSITION_RE.test(pos)
      : typeof pos === "number" && Number.isFinite(pos);
    if (!validPosition) return invalid;
    if (hasTv) {
      const tv: unknown = item.get("tv");
      const tvBase: unknown = item.get("tvBase");
      if (typeof tv !== "string" || !BOARD_TEXT_VER_RE.test(tv)) return invalid;
      if (!Array.isArray(tvBase) || tvBase.length > MAX_TEXT_ANCESTRY
        || !tvBase.every((v) => typeof v === "string" && BOARD_TEXT_VER_RE.test(v))) return invalid;
    }
    if (text.length > MAX_ITEM_TEXT) return full(`An item can be ${MAX_ITEM_TEXT} characters long.`);
    ids.add(id);
  }
  return null;
}

function boardCheck(doc: Y.Doc, before: PollRecord[], author: Parameters<typeof voteChangeProblem>[2]): { problem: BoardRejection } | { problem: null; polls: PollRecord[] } {
  const structure = boardStructureProblem(doc);
  if (structure) return { problem: structure };
  const polls = readPolls(doc);
  if (!Array.isArray(polls)) return { problem: polls };
  const problem = voteChangeProblem(before, polls, author);
  return problem ? { problem } : { problem: null, polls };
}

function voterBallotsChanged(before: readonly PollRecord[], after: readonly PollRecord[], voter: string): boolean {
  const prev = new Map(before.map((p) => [p.ref, p.ballots.get(voter)?.ref ?? null]));
  for (const p of after) {
    const nextRef = p.ballots.get(voter)?.ref ?? null;
    if ((prev.get(p.ref) ?? null) !== nextRef) return true;
  }
  return false;
}

function bumpBallotRev(board: Room["board"], voter: string): number {
  const rev = ++board.ballotSeq;
  board.voterBallotRev.delete(voter);
  board.voterBallotRev.set(voter, rev);
  if (board.voterBallotRev.size > MAX_BOARD_WRITERS) {
    const oldest = board.voterBallotRev.keys().next();
    if (!oldest.done) {
      board.voterBallotRev.delete(oldest.value);
      board.ballotRevEvicted = true;
    }
  }
  return rev;
}

function ballotRevOf(board: Room["board"], voter: string | null): number | undefined {
  if (voter === null) return undefined;
  const rev = board.voterBallotRev.get(voter);
  if (rev !== undefined) return rev;
  return board.ballotRevEvicted ? undefined : 0;
}

/** Decode once before applying: enforce struct/delete-range caps and reject GC/Skip, spoofed, or excess clientIDs. */
function decodeAllowedUpdate(bytes: Uint8Array, owners: Map<number, string>, writer: string): ReturnType<typeof Y.decodeUpdate> | null {
  let decoded: ReturnType<typeof Y.decodeUpdate>;
  try {
    decoded = Y.decodeUpdate(bytes);
  } catch {
    return null;
  }
  if (decoded.structs.length > MAX_BOARD_UPDATE_STRUCTS) return null;
  let deleteRanges = 0;
  for (const ranges of decoded.ds.clients.values()) {
    deleteRanges += ranges.length;
    if (deleteRanges > MAX_BOARD_UPDATE_DELETE_RANGES) return null;
  }
  const unowned = new Set<number>();
  for (const struct of decoded.structs) {
    if (!(struct instanceof Y.Item)) return null;
    const owner = owners.get(struct.id.client);
    if (owner !== undefined && owner !== writer) return null;
    if (owner === undefined) {
      unowned.add(struct.id.client);
      if (unowned.size > MAX_BOARD_NEW_CLIENTS) return null;
    }
  }
  return decoded;
}

/** Find the struct holding `id` in `doc.store`, if already present. */
function structAt(doc: Y.Doc, client: number, clock: number): Y.AbstractStruct | null {
  const list = doc.store.clients.get(client);
  if (!list || list.length === 0) return null;
  let lo = 0;
  let hi = list.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const s = list[mid]!;
    if (clock < s.id.clock) hi = mid - 1;
    else if (clock >= s.id.clock + s.length) lo = mid + 1;
    else return s;
  }
  return null;
}

function sortAndMergeRanges(ranges: readonly { clock: number; len: number }[]): { start: number; end: number }[] {
  if (ranges.length === 0) return [];
  const sorted = ranges.map((r) => ({ start: r.clock, end: r.clock + r.len })).sort((a, b) => a.start - b.start);
  const merged: { start: number; end: number }[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1]!;
    const cur = sorted[i]!;
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

function inSortedRanges(ranges: readonly { start: number; end: number }[], clock: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const r = ranges[mid]!;
    if (clock < r.start) hi = mid - 1;
    else if (clock >= r.end) lo = mid + 1;
    else return true;
  }
  return false;
}

/** True when `decoded` integrated a new write into an already-deleted vote or checklist row (which Yjs immediately turns into GC). */
function deletedTargetAfterApply(doc: Y.Doc, decoded: ReturnType<typeof Y.decodeUpdate>, before: Map<number, number>): "vote" | "item" | null {
  const mergedDs = new Map<number, { start: number; end: number }[]>();
  const deletedInUpdate = (client: number, clock: number): boolean => {
    let ranges = mergedDs.get(client);
    if (ranges === undefined) {
      const raw = decoded.ds.clients.get(client);
      ranges = raw ? sortAndMergeRanges(raw) : [];
      mergedDs.set(client, ranges);
    }
    return ranges.length > 0 && inSortedRanges(ranges, clock);
  };
  for (const struct of decoded.structs) {
    if (!(struct instanceof Y.Item)) continue;
    if (struct.id.clock + struct.length <= (before.get(struct.id.client) ?? 0)) continue;
    if (deletedInUpdate(struct.id.client, struct.id.clock)) continue;
    const integrated = structAt(doc, struct.id.client, struct.id.clock);
    if (!(integrated instanceof Y.GC)) continue;
    const sub = struct.parentSub ?? "";
    const val = struct.content instanceof Y.ContentAny ? struct.content.arr[0] : undefined;
    const isBallot = typeof val === "object" && val !== null && "option" in val && "name" in val;
    return sub.startsWith(BALLOT_PREFIX) || sub === "question" || sub === "options" || sub === "creator" || sub === "closed" || sub === "closedBy" || isBallot
      ? "vote"
      : "item";
  }
  return null;
}

/** Snapshot each live checklist row's text and version token before applying an update. */
function readItemTextVersions(doc: Y.Doc): Map<string, { text: string; tv: string | null }> {
  const out = new Map<string, { text: string; tv: string | null }>();
  for (let part = doc.getArray<unknown>("items")._start; part; part = part.right) {
    if (part.deleted || !(part.content instanceof Y.ContentType)) continue;
    const map = part.content.type;
    if (!(map instanceof Y.Map)) continue;
    const id = map.get("id");
    const text = map.get("text");
    if (typeof id !== "string" || typeof text !== "string") continue;
    const tv = map.get("tv");
    out.set(id, { text, tv: typeof tv === "string" ? tv : null });
  }
  return out;
}

/**
 * Keep checklist version metadata bound to the text it describes. When a mixed-version write leaves
 * a row's winning `text` and winning `tv`/`tvBase` from different writes, or changes `text` while
 * keeping the same `tv`, delete `tv` and `tvBase` in a server-authored DeleteSet so no client treats
 * the row as the old version or inherits stale ancestry.
 */
function stripMismatchedTextVersions(
  doc: Y.Doc,
  beforeItems: Map<string, { text: string; tv: string | null }>,
  before: Map<number, number>,
): Uint8Array | null {
  const mismatched: Y.Map<unknown>[] = [];
  const isNew = (item: Y.Item | undefined): boolean =>
    item !== undefined && item.id.clock + item.length > (before.get(item.id.client) ?? 0);
  for (let part = doc.getArray<unknown>("items")._start; part; part = part.right) {
    if (part.deleted || !(part.content instanceof Y.ContentType)) continue;
    const map = part.content.type;
    if (!(map instanceof Y.Map) || (!map.has("tv") && !map.has("tvBase"))) continue;
    const id = map.get("id");
    const text = map.get("text");
    const tv = map.get("tv");
    if (typeof id !== "string" || typeof text !== "string" || typeof tv !== "string") continue;
    const textNew = isNew(map._map.get("text"));
    const tvNew = isNew(map._map.get("tv"));
    const tvBaseNew = isNew(map._map.get("tvBase"));
    const prev = beforeItems.get(id);
    const sameTvDifferentText = prev !== undefined && prev.tv === tv && prev.text !== text;
    if (textNew !== tvNew || tvNew !== tvBaseNew || sameTvDifferentText) {
      mismatched.push(map);
    }
  }
  if (mismatched.length === 0) return null;
  let delta: Uint8Array | undefined;
  const capture = (u: Uint8Array) => { delta = u; };
  doc.on("update", capture);
  doc.transact(() => {
    for (const map of mismatched) {
      map.delete("tv");
      map.delete("tvBase");
    }
  });
  doc.off("update", capture);
  return delta ?? null;
}

function pruneStagedSplits(staged: Map<string, StagedSplit>, now: number): void {
  for (const [writer, entry] of staged) {
    if (now - entry.updatedAt >= BOARD_SPLIT_TIMEOUT_MS) staged.delete(writer);
  }
}

/**
 * A copy of the board with the update(s) applied, the clientIDs whose clock grew, the votes as they
 * were before it, and the pre-apply state vector.
 */
function applied(board: Uint8Array, updates: readonly Uint8Array[]): {
  doc: Y.Doc;
  grown: number[];
  polls: PollRecord[];
  before: Map<number, number>;
  beforeItems: Map<string, { text: string; tv: string | null }>;
} | null {
  const next = new Y.Doc();
  try {
    Y.applyUpdate(next, board);
    // The stored board passed these checks when it was accepted.
    const polls = readPolls(next);
    const beforeItems = readItemTextVersions(next);
    const before = Y.decodeStateVector(Y.encodeStateVector(next));
    for (const bytes of updates) Y.applyUpdate(next, bytes);
    const after = Y.decodeStateVector(Y.encodeStateVector(next));
    const grown: number[] = [];
    for (const [client, clock] of after) {
      if (clock > (before.get(client) ?? 0)) grown.push(client);
    }
    return { doc: next, grown, polls: Array.isArray(polls) ? polls : [], before, beforeItems };
  } catch {
    next.destroy();
    return null;
  }
}

/** Drop deleted structs and rebalance the live rows in their existing order. */
function compactBoard(doc: Y.Doc): { encoded: Uint8Array; client: number } {
  const items = doc.getArray<Y.Map<unknown>>("items").toArray()
    .map((item) => ({ item, key: orderKey(item.get("pos"), String(item.get("id"))) }))
    .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const compact = new Y.Doc();
  const client = compact.clientID;
  compact.getArray("items").push(items.map(({ item }, index) => {
    const row = new Y.Map<unknown>();
    for (const [field, value] of item.entries()) row.set(field, Array.isArray(value) ? [...value] : value);
    // Fixed-width keys leave room between neighbours and on either end.
    row.set("pos", ((index + 1) * 32).toString(36).padStart(3, "0"));
    return row;
  }));
  compact.getText("notes").insert(0, doc.getText("notes").toString());
  // Votes keep their order, fields and ballots. Their Yjs items are new, so in-flight changes rebase.
  const votes = doc.getArray<Y.Map<unknown>>("votes").toArray();
  if (votes.length > 0) {
    compact.getArray("votes").push(votes.map((vote) => {
      const copy = new Y.Map<unknown>();
      for (const [field, value] of vote.entries()) copy.set(field, value);
      return copy;
    }));
  }
  const encoded = Y.encodeStateAsUpdate(compact);
  compact.destroy();
  return { encoded, client };
}

/** The board compacted for keeping, or null when there's nothing on it. */
export function boardToKeep(encoded: Uint8Array): Uint8Array | null {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, encoded);
    const blank = doc.getArray("items").length === 0 && doc.getText("notes").length === 0 && doc.getArray("votes").length === 0;
    return blank ? null : compactBoard(doc).encoded;
  } finally {
    doc.destroy();
  }
}

/**
 * A kept board read back from storage, compacted under a fresh author, or null if it can't be trusted:
 * too big, an incomplete Yjs update, or content the board would reject.
 */
export function restoredBoard(bytes: Uint8Array): { encoded: Uint8Array; client: number } | null {
  if (bytes.byteLength > MAX_BOARD_STATE_BYTES) return null;
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, bytes);
    if (boardStructureProblem(doc) || !Array.isArray(readPolls(doc))) return null;
    // A restore starts a new room lifetime. Open ballots only count while the voter is present.
    doc.transact(() => {
      for (const vote of doc.getArray<Y.Map<unknown>>("votes").toArray()) {
        if (vote.get("closed") === true) continue;
        for (const key of vote.keys()) if (key.startsWith(BALLOT_PREFIX)) vote.delete(key);
      }
    });
    const compacted = compactBoard(doc);
    return compacted.encoded.byteLength > MAX_BOARD_STATE_BYTES ? null : compacted;
  } catch {
    return null;
  } finally {
    doc.destroy();
  }
}

function publicInfo(m: Member): MemberInfo {
  return { id: m.id, name: m.name, state: m.state, session: m.session };
}

function snapshot(room: Room): RoomInfo {
  return { hostId: room.hostId, locked: room.locked, members: room.members.map(publicInfo) };
}

function notJoined(conn: ConnId): Effect {
  return { kind: "send", to: conn, msg: { t: "error", code: "not_joined", message: "Join a room first." } };
}

/** Tokens a room refuses for the rest of its life. Bounded: the oldest go first, long after their grace has passed. */
const MAX_REVOKED = 1024;

function revoke(room: Room, token: string): void {
  room.revoked.add(token);
  if (room.revoked.size > MAX_REVOKED) room.revoked.delete(room.revoked.values().next().value!);
}
