// How long a kept room's board lasts and what is stored beside it, on Bun and on Cloudflare alike.
// The board bytes themselves are what Rooms hands out: a compacted Yjs update (see boardToKeep).

import { BOARD_PROTOCOL_VERSION } from "../shared/board.ts";

/** A kept board is deleted this long after its room was last visited. */
export const KEPT_BOARD_MS = 7 * 24 * 3600 * 1000;

/** `visitedAt`: when the room last emptied or started again. `v`: the board protocol that wrote it. */
export interface KeptBoardMeta {
  v: number;
  visitedAt: number;
}

export function keptBoardMeta(now: number): KeptBoardMeta {
  return { v: BOARD_PROTOCOL_VERSION, visitedAt: now };
}

/** A board from another protocol version, or past its 7 days, is dropped rather than restored. */
export function keptBoardUsable(meta: unknown, now: number): meta is KeptBoardMeta {
  if (typeof meta !== "object" || meta === null) return false;
  const { v, visitedAt } = meta as Partial<KeptBoardMeta>;
  return v === BOARD_PROTOCOL_VERSION && typeof visitedAt === "number" && Number.isFinite(visitedAt) && now < visitedAt + KEPT_BOARD_MS;
}
