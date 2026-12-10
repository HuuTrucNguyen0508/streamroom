// Signaling protocol shared by the server and the browser.
// Everything that crosses the wire is parsed here; the rest of the code trusts these types.

import { BOARD_MAX_UPDATE_BASE64, BOARD_SPLIT_ID_RE, MAX_BOARD_SPLIT_PIECES, isBoardUpdate } from "./board.ts";

/** Seats per room: the host picks a number when creating it. Mesh calls get heavy past ~10. */
export const DEFAULT_SEATS = 3;
export const MIN_SEATS = 2;
export const MAX_SEATS = 10;

/** A seat count from a query string or JSON body, or null when absent or out of range. */
export function parseSeats(v: unknown): number | null {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= MIN_SEATS && n <= MAX_SEATS ? n : null;
}
export const MAX_NON_BOARD_MESSAGE_BYTES = 64 * 1024;
export const MAX_MESSAGE_BYTES = BOARD_MAX_UPDATE_BASE64 + 256;
/** Clients ping this often. */
export const PING_INTERVAL_MS = 20_000;
/**
 * A connection silent this long is dead (two missed pings): a VPN or network switch can drop it
 * without a close reaching either side. The server frees its seat; the client reconnects and resumes.
 */
export const SILENT_DROP_MS = 50_000;
/** How long a member who dropped (not pressed Leave) may come back with their resume token. */
export const RESUME_GRACE_MS = 30_000;
export const MAX_NAME_LENGTH = 32;
/** Chat text limit in UTF-16 units, after cleaning. Longer messages are refused, not truncated. */
export const MAX_CHAT_TEXT = 2000;
/** The room keeps at most this many chat entries and this many serialized bytes, dropping the oldest. */
export const CHAT_HISTORY = 100;
export const CHAT_HISTORY_BYTES = 256 * 1024;
/** Receivers hold a whole file in memory until it is saved, so files are capped per file. */
export const MAX_FILE_BYTES = 1024 ** 3;
export const MAX_FILE_NAME = 255;

/** Room IDs are 16 random bytes (128 bits) encoded as unpadded base64url: 22 chars. */
const ID_128_RE = /^[A-Za-z0-9_-]{22}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MEMBER_ID_RE = /^[A-Za-z0-9_-]{8,32}$/;
const FILE_ID_RE = /^[A-Za-z0-9_-]{16}$/;
const MIME_RE = /^[\w.+-]+\/[\w.+-]+$/;

export type RoomId = string & { readonly __brand: "RoomId" };
export type MemberId = string & { readonly __brand: "MemberId" };
export type FileId = string & { readonly __brand: "FileId" };

export function isRoomId(value: unknown): value is RoomId {
  return typeof value === "string" && ID_128_RE.test(value);
}

/** The room in a pasted invite: a bare room code, or any link with /r/<code> in it. */
export function roomIdFromInvite(text: string): RoomId | null {
  const trimmed = text.trim();
  const code = /(?:^|\/)r\/([^/?#\s]+)/.exec(trimmed)?.[1] ?? trimmed;
  return isRoomId(code) ? code : null;
}

/**
 * The person isn't coming straight back: they pressed Leave (Signaling.close sends 1000/"bye"), or
 * closed or reloaded the tab (the browser sends 1001, going away), which takes their files with it.
 * A dropped connection sends neither.
 */
export function isDeliberateLeave(code: number, reason: string): boolean {
  return (code === 1000 && reason === "bye") || code === 1001;
}

export function isMemberId(value: unknown): value is MemberId {
  return typeof value === "string" && MEMBER_ID_RE.test(value);
}

export function isFileId(value: unknown): value is FileId {
  return typeof value === "string" && FILE_ID_RE.test(value);
}

export function randomId(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let bin = "";
  for (const b of buf) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function newRoomId(): RoomId {
  return randomId(16) as RoomId;
}

/** Lightest first, as the share menu lists them. */
const LEGACY_PRESET_IDS = ["text", "motion", "max"] as const;
export const PRESET_IDS = ["saver", ...LEGACY_PRESET_IDS] as const;
export type PresetId = (typeof PRESET_IDS)[number];

export interface ShareState {
  streamId: string;
  /** Fallback for older clients and servers. */
  preset: (typeof LEGACY_PRESET_IDS)[number];
  quality?: PresetId;
  hasAudio: boolean;
}

/** The preset a share runs at. Tabs read server messages unparsed, so a quality from a newer release falls back. */
export function sharePreset(share: ShareState): PresetId {
  return PRESET_IDS.find((id) => id === share.quality) ?? LEGACY_PRESET_IDS.find((id) => id === share.preset) ?? "text";
}

/** What a member tells the room about itself. Media flows peer-to-peer; this is just presence. */
export interface MemberState {
  muted: boolean;
  hasMic: boolean;
  /** MediaStream id of the member's screen share (matches the remote stream id), or null. */
  share: ShareState | null;
  /** Hears nothing from the room (and is muted). Absent from older clients, which means false. */
  deafened?: boolean;
  /**
   * The stream id of the friend's share on this member's stage, or null for none or their own. A
   * sharer sends its screen's picture only to friends watching it. Absent from older clients, which
   * means every share.
   */
  watching?: string | null;
}

export interface MemberInfo {
  id: MemberId;
  name: string;
  state: MemberState;
  /**
   * New on every join, even when the member id is kept across a drop. Signals name it, so one meant
   * for a presence that has since been replaced is dropped. Absent from older servers.
   */
  session?: string;
}

export interface RoomInfo {
  hostId: MemberId | null;
  locked: boolean;
  members: MemberInfo[];
}

/** Opaque WebRTC payload relayed between peers. */
export interface SignalData {
  description?: { type: "offer" | "answer" | "rollback" | "pranswer"; sdp?: string };
  candidate?: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null; usernameFragment?: string | null } | null;
}

/** A file offered in the chat. The bytes travel peer-to-peer from the sender; the server only sees this. */
export interface FileMeta {
  id: FileId;
  name: string;
  size: number;
  mime: string;
}

export type ChatBody = { kind: "text"; text: string } | { kind: "file"; file: FileMeta };

export interface ChatEntry {
  /** Order within one room lifetime; restarts when the room empties. */
  seq: number;
  from: MemberId;
  /** The sender's name when they sent it, so entries outlive their sender. */
  name: string;
  at: number;
  body: ChatBody;
}

export type ClientMessage =
  /**
   * `keep`: a live tab reconnecting after a drop asks to keep its member id, so friends' file cards
   * and screen pins still point at it. A reload never sends it: its files and links are gone.
   */
  /** `voter`: the browser's voter secret, shared by its tabs; see `voterKey`. */
  | { t: "join"; room: RoomId; name: string; resume: string | null; state: MemberState; keep?: true; boardWriter?: string; voter?: string; boardVersion?: number; boardClear?: true }
  | { t: "signal"; to: MemberId; data: SignalData; /** The target's `MemberInfo.session`, when known. */ session?: string }
  | { t: "state"; state: MemberState }
  | { t: "lock"; locked: boolean }
  /** Host only: empty the board for everyone, and drop a kept room's saved copy. */
  | { t: "board-clear" }
  /** Host only: take a friend out of the room, as if they pressed Leave. */
  | { t: "remove"; id: MemberId }
  | { t: "chat"; body: ChatBody }
  | BoardUpdate
  | { t: "ping" };

export type JoinError = "full" | "locked";
export type ErrorCode = JoinError | "bad_request" | "not_joined" | "not_host" | "slow_down" | "board_clear_failed";

/** Groups pieces of one split notes edit so the server validates and commits them atomically. */
export interface BoardSplit {
  id: string;
  index: number;
  count: number;
}
/** One base64 Yjs update with a sequence number local to the tab. */
export type BoardUpdate = { t: "board"; seq: number; generation: number; update: string; split?: BoardSplit };
export type BoardRejection = { code: "board_full" | "board_invalid" | "board_upgrade"; message: string };
/** The last batch settled for this writer, in the generation it was sent from. */
export type BoardSettlement = Pick<BoardUpdate, "seq" | "generation"> & ({ code: "ok" } | BoardRejection);
/** The current Yjs history and the receiving tab's last settled batch. */
export type BoardSnapshot = { board: string; generation: number; settled: BoardSettlement | null; ballotRev?: number; cleared?: number };
export type BoardReply =
  | { t: "board-reply"; seq: number; code: "ok"; ballotRev?: number }
  | { t: "board-reply"; seq: number; code: "board_slow_down" }
  | ({ t: "board-reply"; seq: number; code: "board_stale" } & BoardSnapshot)
  | ({ t: "board-reply"; seq: number } & BoardRejection & BoardSnapshot);

export type ServerMessage =
  /**
   * `board`: the room's whole board as one update. `boardEpoch` names this room's lifetime: a room
   * that emptied and started again at the same invite has a new one, and a board of its own.
   */
  | { t: "joined"; you: MemberId; resume: string; room: RoomInfo; chat: ChatEntry[]; board: string; boardEpoch: string; boardGeneration: number; boardSettled: BoardSettlement | null; boardSplitStaging?: true; boardBallotRev?: number; boardCleared?: number }
  | { t: "error"; code: ErrorCode; message: string }
  | { t: "member-joined"; member: MemberInfo }
  /** `gone`: they pressed Leave, so they aren't coming straight back. Absent after a drop, and from older servers. */
  | { t: "member-left"; id: MemberId; gone?: true }
  /**
   * The host removed you; the socket closes next. Older clients ignore it and reconnect, and their
   * join is refused as `locked`, which they already treat as the end.
   */
  | { t: "removed" }
  | { t: "member-state"; id: MemberId; state: MemberState }
  | { t: "room"; hostId: MemberId | null; locked: boolean }
  | { t: "signal"; from: MemberId; data: SignalData }
  | { t: "chat"; entry: ChatEntry }
  /** A friend's board update, relayed as they sent it. */
  | { t: "board"; update: string }
  | ({ t: "board-snapshot" } & BoardSnapshot)
  | BoardReply
  | { t: "pong" };

export interface RoomPeek {
  members: number;
  max: number;
  locked: boolean;
  /** The host kept this room: its link never expires. */
  permanent?: boolean;
  /** A kept room's optional name. */
  name?: string | null;
}

// ---------------------------------------------------------------------------
// Parsing (server side boundary). Returns null on anything malformed.

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Replaces lone UTF-16 surrogates with U+FFFD so strings contain only Unicode scalar values. */
export function toUnicodeScalars(s: string): string {
  return s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, (m) => (m.length === 2 ? m : "\uFFFD"));
}

export function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = toUnicodeScalars(raw)
    .replace(INVISIBLE_CHARS, "")
    .replace(/[\p{Cc}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (name.length === 0) return null;
  return Array.from(name).slice(0, MAX_NAME_LENGTH).join("");
}

const INVISIBLE_CHARS = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufeff\uffa0]/gu;
const UNSAFE_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Keeps newlines, strips other control and bidi-override characters, trims. Null when empty or too long. */
export function cleanChatText(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > MAX_CHAT_TEXT * 2) return null;
  const text = raw.replace(/\r\n?/g, "\n").replace(UNSAFE_CHARS, "").replace(INVISIBLE_CHARS, "").replace(/\n(?:[ \t]*\n){3,}/g, "\n\n\n").trim();
  return text.length === 0 || text.length > MAX_CHAT_TEXT ? null : text;
}

/** A name that is safe to show and to save under: no control, bidi or path characters. */
export function cleanFileName(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > MAX_FILE_NAME * 4) return null;
  const name = raw.replace(UNSAFE_CHARS, "").replace(INVISIBLE_CHARS, "").replace(/[\t\n/\\]/g, "_").trim();
  if (name.length === 0 || name === "." || name === "..") return null;
  return Array.from(name).slice(0, MAX_FILE_NAME).join("");
}

/** Parses file metadata from a chat message. The client runs it again on receipt. */
export function parseFileMeta(v: unknown): FileMeta | null {
  if (!isObject(v)) return null;
  const name = cleanFileName(v.name);
  const { id, size, mime } = v;
  if (!isFileId(id) || name === null) return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > MAX_FILE_BYTES) return null;
  if (typeof mime !== "string" || mime.length > 127 || (mime !== "" && !MIME_RE.test(mime))) return null;
  return { id, name, size, mime };
}

export function parseChatBody(v: unknown): ChatBody | null {
  if (!isObject(v)) return null;
  if (v.kind === "text") {
    const text = cleanChatText(v.text);
    return text === null ? null : { kind: "text", text };
  }
  if (v.kind === "file") {
    const file = parseFileMeta(v.file);
    return file === null ? null : { kind: "file", file };
  }
  return null;
}

function parseState(v: unknown): MemberState | null {
  if (!isObject(v)) return null;
  // Older clients also send `music`; extra fields are ignored.
  const { muted, hasMic, share, deafened, watching } = v;
  if (typeof muted !== "boolean" || typeof hasMic !== "boolean") return null;
  let parsedShare: MemberState["share"] = null;
  if (share !== null && share !== undefined) {
    if (!isObject(share)) return null;
    const { streamId, hasAudio } = share;
    if (typeof streamId !== "string" || streamId.length === 0 || streamId.length > 128) return null;
    const preset = LEGACY_PRESET_IDS.find((id) => id === share.preset);
    if (preset === undefined) return null;
    if (typeof hasAudio !== "boolean") return null;
    const quality = PRESET_IDS.find((id) => id === share.quality);
    parsedShare = { streamId, preset, hasAudio, ...(quality === undefined ? {} : { quality }) };
  }
  if (deafened !== undefined && typeof deafened !== "boolean") return null;
  if (watching !== undefined && watching !== null && (typeof watching !== "string" || watching.length === 0 || watching.length > 128)) return null;
  // Deafened always means muted too; a state claiming otherwise is read as not deafened.
  return { muted, hasMic, share: parsedShare, ...(deafened === true && muted ? { deafened: true } : {}), ...(watching !== undefined ? { watching } : {}) };
}

const DESCRIPTION_TYPES = new Set(["offer", "answer", "rollback", "pranswer"]);

function parseSignal(v: unknown): SignalData | null {
  if (!isObject(v)) return null;
  const out: SignalData = {};
  if (v.description !== undefined) {
    const d = v.description;
    if (!isObject(d) || typeof d.type !== "string" || !DESCRIPTION_TYPES.has(d.type)) return null;
    if (d.sdp !== undefined && typeof d.sdp !== "string") return null;
    out.description = { type: d.type as "offer", ...(typeof d.sdp === "string" ? { sdp: d.sdp } : {}) };
  }
  if (v.candidate !== undefined) {
    const c = v.candidate;
    if (c === null) out.candidate = null;
    else {
      if (!isObject(c) || typeof c.candidate !== "string") return null;
      out.candidate = {
        candidate: c.candidate,
        sdpMid: typeof c.sdpMid === "string" ? c.sdpMid : null,
        sdpMLineIndex: typeof c.sdpMLineIndex === "number" ? c.sdpMLineIndex : null,
        usernameFragment: typeof c.usernameFragment === "string" ? c.usernameFragment : null,
      };
    }
  }
  if (out.description === undefined && out.candidate === undefined) return null;
  return out;
}

export function parseClientMessage(raw: string): ClientMessage | null {
  if (raw.length > MAX_MESSAGE_BYTES) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(v) || (v.t !== "board" && raw.length > MAX_NON_BOARD_MESSAGE_BYTES)) return null;
  switch (v.t) {
    case "join": {
      const name = cleanName(v.name);
      const state = parseState(v.state);
      if (!isRoomId(v.room) || name === null || state === null) return null;
      const { boardWriter, voter, boardVersion } = v;
      if (boardWriter !== undefined && (typeof boardWriter !== "string" || !ID_128_RE.test(boardWriter))) return null;
      if (voter !== undefined && (typeof voter !== "string" || !ID_128_RE.test(voter))) return null;
      if (boardVersion !== undefined && (typeof boardVersion !== "number" || !Number.isSafeInteger(boardVersion) || boardVersion < 1)) return null;
      const resume = typeof v.resume === "string" && TOKEN_RE.test(v.resume) ? v.resume : null;
      return { t: "join", room: v.room, name, resume, state, ...(v.keep === true ? { keep: true } : {}), ...(boardWriter ? { boardWriter } : {}), ...(voter ? { voter } : {}), ...(boardVersion !== undefined ? { boardVersion } : {}), ...(v.boardClear === true ? { boardClear: true } : {}) };
    }
    case "signal": {
      const data = parseSignal(v.data);
      if (!isMemberId(v.to) || data === null) return null;
      return { t: "signal", to: v.to, data, ...(isMemberId(v.session) ? { session: v.session } : {}) };
    }
    case "state": {
      const state = parseState(v.state);
      return state === null ? null : { t: "state", state };
    }
    case "lock":
      return typeof v.locked === "boolean" ? { t: "lock", locked: v.locked } : null;
    case "board-clear":
      return { t: "board-clear" };
    case "remove":
      return isMemberId(v.id) ? { t: "remove", id: v.id } : null;
    case "chat": {
      const body = parseChatBody(v.body);
      return body === null ? null : { t: "chat", body };
    }
    case "board": {
      if (typeof v.seq !== "number" || !Number.isSafeInteger(v.seq) || v.seq <= 0
        || typeof v.generation !== "number" || !Number.isSafeInteger(v.generation) || v.generation < 0
        || !isBoardUpdate(v.update)) return null;
      let split: BoardSplit | undefined;
      if (v.split !== undefined) {
        if (!isObject(v.split)
          || typeof v.split.id !== "string" || !BOARD_SPLIT_ID_RE.test(v.split.id)
          || typeof v.split.index !== "number" || !Number.isSafeInteger(v.split.index) || v.split.index < 0
          || typeof v.split.count !== "number" || !Number.isSafeInteger(v.split.count)
          || v.split.count < 2 || v.split.count > MAX_BOARD_SPLIT_PIECES
          || v.split.index >= v.split.count) return null;
        split = { id: v.split.id, index: v.split.index, count: v.split.count };
      }
      return { t: "board", seq: v.seq, generation: v.generation, update: v.update, ...(split ? { split } : {}) };
    }
    case "ping":
      return { t: "ping" };
    default:
      return null;
  }
}
