// The room's shared board: a checklist and free-form notes, kept as one Yjs document.

/** One atomic update and the whole live board share the same decoded size limit. */
export const MAX_BOARD_STATE_BYTES = 256 * 1024;
export const MAX_BOARD_UPDATE_BYTES = MAX_BOARD_STATE_BYTES;
export const BOARD_COMPACT_BYTES = MAX_BOARD_STATE_BYTES * 0.75;
/** After compaction, don't compact for size again until the encoded board grows by at least this much. */
export const BOARD_COMPACT_GROWTH_BYTES = 32 * 1024;
export const BOARD_TOKEN_BYTES = 16 * 1024;
export const BOARD_MAX_UPDATE_BASE64 = Math.ceil(MAX_BOARD_UPDATE_BYTES / 3) * 4;
export const MAX_BOARD_WRITERS = 256;
export const MAX_BOARD_OWNERS = 1024;
export const MAX_BOARD_NEW_CLIENTS = 4;
/** Per-update Yjs complexity caps: keeps decoding/applying fast and refuses pathological updates. */
export const MAX_BOARD_UPDATE_STRUCTS = 256;
export const MAX_BOARD_UPDATE_DELETE_RANGES = 2048;
/** Atomic split-notes staging bounds on the server. */
export const BOARD_PROTOCOL_VERSION = 2;
export const MAX_BOARD_SPLIT_PIECES = 32;
export const MAX_BOARD_STAGED_BYTES = MAX_BOARD_UPDATE_BYTES * 2;
export const BOARD_SPLIT_TIMEOUT_MS = 15_000;
export const BOARD_SPLIT_ID_RE = /^[A-Za-z0-9_-]{8,32}$/;
export const MAX_BOARD_ITEMS = 100;
export const MAX_ITEM_TEXT = 200;
export const MAX_NOTES = 20_000;
export const MAX_BOARD_POSITION = 15 * 1024;
export const BOARD_COMPACT_POSITION = 96;
export const BOARD_POSITION_RE = /^[0-9A-Za-z]+$/;
/** Checklist item text version nonce and bounded ancestor trail for concurrent-rename detection. */
export const BOARD_TEXT_VER_RE = /^[A-Za-z0-9_-]{8,32}$/;
export const MAX_TEXT_ANCESTRY = 32;
/** Board updates per member: a burst of this many, refilled at one per BOARD_REFILL_MS. */
export const BOARD_BURST = 30;
export const BOARD_REFILL_MS = 100;
/** Room-wide board budget across all members, in 16 KiB tokens. */
export const BOARD_ROOM_BURST = 300;
export const BOARD_ROOM_REFILL_MS = 25;
/** Room-wide compaction cap: burst of 6, refilled at 1 per 10 s (6 per minute). */
export const BOARD_COMPACT_BURST = 6;
export const BOARD_COMPACT_REFILL_MS = 10_000;

const NON_BASE64 = /[^A-Za-z0-9+/]/;

function isBase64(value: string): boolean {
  const end = value.length - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
  return value.length % 4 === 0 && !NON_BASE64.test(value.slice(0, end));
}

/** A board update as it travels: base64, non-empty, within the decoded byte limit. */
export function isBoardUpdate(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= BOARD_MAX_UPDATE_BASE64 && isBase64(v) && decodedLength(v) <= MAX_BOARD_UPDATE_BYTES;
}

export function boardUpdateCost(update: string): number {
  return Math.max(1, Math.ceil(decodedLength(update) / BOARD_TOKEN_BYTES));
}

function decodedLength(b64: string): number {
  return (b64.length / 4) * 3 - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
}

export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Null when the text isn't base64. */
export function fromBase64(b64: string): Uint8Array | null {
  if (!isBase64(b64)) return null;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Include the row ID in the key so even concurrent moves into the same gap leave room. */
export function orderKey(pos: unknown, id: string): string {
  let suffix = "";
  for (let i = 0; i < id.length; i++) suffix += id.charCodeAt(i).toString(16).padStart(4, "0");
  suffix = suffix.replace(/[0-9a-f]/g, (digit) => "abcdefghijklmnop".charAt(parseInt(digit, 16)));
  return `${typeof pos === "string" ? pos : legacyPosition(pos)}0${suffix}1`;
}

/** Map old numeric positions to strings that sort in the same order, including negative positions. */
function legacyPosition(pos: unknown): string {
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, typeof pos === "number" && Number.isFinite(pos) ? pos || 0 : 0);
  const value = bits.getBigUint64(0);
  const sign = 1n << 63n;
  const sortable = value & sign ? BigInt.asUintN(64, ~value) : value ^ sign;
  return `V${sortable.toString(16).padStart(16, "0")}`;
}
