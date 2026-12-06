// The room's shared board: a checklist and free-form notes, kept as one Yjs document.
// The server only checks that an update is valid and that the board stays under its size cap;
// what's inside (the item maps, the notes text) is the client's business.

/** One update on the wire, decoded. Big local edits are split into transactions that fit. */
export const MAX_BOARD_UPDATE_BYTES = 16 * 1024;
/**
 * The whole board, encoded. Room for every item and the notes at their limits in three-byte
 * characters (about 120 KB), plus the document's own bookkeeping.
 */
export const MAX_BOARD_STATE_BYTES = 256 * 1024;
export const MAX_BOARD_ITEMS = 100;
export const MAX_ITEM_TEXT = 200;
export const MAX_NOTES = 20_000;
/** Leave room for the rest of the item and its Yjs update header. */
export const MAX_BOARD_POSITION = MAX_BOARD_UPDATE_BYTES - 1024;
export const BOARD_POSITION_RE = /^[0-9A-Za-z]+$/;
/** Board updates per member: a burst of this many, refilled at one per BOARD_REFILL_MS. */
export const BOARD_BURST = 30;
export const BOARD_REFILL_MS = 100;

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_UPDATE_BASE64 = Math.ceil(MAX_BOARD_UPDATE_BYTES / 3) * 4;

/** A board update as it travels: base64, non-empty, no bigger than MAX_BOARD_UPDATE_BYTES decoded. */
export function isBoardUpdate(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= MAX_UPDATE_BASE64 && BASE64_RE.test(v) && decodedLength(v) <= MAX_BOARD_UPDATE_BYTES;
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
  if (!BASE64_RE.test(b64)) return null;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
