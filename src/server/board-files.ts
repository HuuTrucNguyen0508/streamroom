// Bun's BoardKeeper: one JSON file per kept room next to ROOMS_FILE, written atomically.

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BOARD_MAX_UPDATE_BASE64, fromBase64, isBoardUpdate, toBase64 } from "../shared/board.ts";
import { isRoomId, type RoomId } from "../shared/protocol.ts";
import { keptBoardMeta, keptBoardUsable } from "./kept-boards.ts";
import type { BoardKeeper } from "./rooms.ts";

export class BoardFiles implements BoardKeeper {
  private readonly dir: string;
  private readonly isKept: (roomId: RoomId) => boolean;
  private readonly now: () => number;

  constructor(dir: string, isKept: (roomId: RoomId) => boolean, now: () => number = () => Date.now()) {
    this.dir = dir;
    this.isKept = isKept;
    this.now = now;
  }

  keeps(roomId: RoomId): boolean {
    return this.isKept(roomId);
  }

  restore(roomId: RoomId): Uint8Array | null {
    const board = this.read(roomId);
    // Starting the room again is a visit: its 7 days start over.
    if (board) this.write(roomId, board);
    return board;
  }

  keep(roomId: RoomId, board: Uint8Array | null): void {
    if (board) this.write(roomId, board);
    else this.clear(roomId);
  }

  clear(roomId: RoomId): void {
    rmSync(this.path(roomId), { force: true });
  }

  /** Delete boards past their 7 days, unreadable ones, and ones whose room is no longer kept. Skips rooms in use. */
  sweep(inUse: (roomId: RoomId) => boolean): void {
    let names: string[];
    try { names = readdirSync(this.dir); } catch { return; }
    for (const name of names) {
      const id = /^(.+)\.json(?:\.tmp)?$/.exec(name)?.[1];
      if (!isRoomId(id) || inUse(id)) continue;
      if (name.endsWith(".tmp")) rmSync(join(this.dir, name), { force: true });
      else if (!this.isKept(id)) this.clear(id);
      else this.read(id);
    }
  }

  private path(roomId: RoomId): string {
    if (!isRoomId(roomId)) throw new TypeError("Invalid room id");
    return join(this.dir, `${roomId}.json`);
  }

  /** The stored board, or null. A stale or unreadable file is deleted. */
  private read(roomId: RoomId): Uint8Array | null {
    const path = this.path(roomId);
    const file = statSync(path, { throwIfNoEntry: false });
    if (!file?.isFile()) return null;

    let board: Uint8Array | null = null;
    try {
      if (file.size <= BOARD_MAX_UPDATE_BASE64 + 128) {
        const record: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (keptBoardUsable(record, this.now()) && "board" in record && isBoardUpdate(record.board)) board = fromBase64(record.board);
      }
    } catch {
      // Unreadable: dropped below.
    }
    if (!board) this.clear(roomId);
    return board;
  }

  private write(roomId: RoomId, board: Uint8Array): void {
    const path = this.path(roomId);
    try {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(`${path}.tmp`, JSON.stringify({ ...keptBoardMeta(this.now()), board: toBase64(board) }));
      renameSync(`${path}.tmp`, path);
    } catch (err) {
      // Never the board or the room id: both are private to the room.
      console.error("couldn't save a kept board", (err as NodeJS.ErrnoException).code ?? err);
    }
  }
}
