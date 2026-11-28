// Which friends' messages a reader scrolled up in the chat has missed. Entries are tracked by
// sender, number and time, not by number alone: a room that empties starts numbering again at 1,
// and file cards kept from before (retainFileCards) stay at the front with their old numbers.

import type { ChatEntry } from "../../shared/protocol.ts";

export const entryKey = (e: Pick<ChatEntry, "from" | "seq" | "at">): string => `${e.from}/${e.seq}/${e.at}`;

/**
 * After the chat changed while the reader was scrolled up: the first friend's entry that arrived
 * after `lastSeen`, if any. `replaced` when `lastSeen` is gone because the history was replaced (a
 * rejoin): there's nothing to point back to then, so the caller starts over from the newest entry.
 */
export function firstArrived(chat: readonly ChatEntry[], own: ReadonlySet<string>, lastSeen: string | null): { fresh: ChatEntry | null; replaced: boolean } {
  const seen = lastSeen === null ? -1 : chat.findLastIndex((e) => entryKey(e) === lastSeen);
  if (lastSeen !== null && seen === -1) return { fresh: null, replaced: true };
  return { fresh: chat.slice(seen + 1).find((e) => !own.has(e.from)) ?? null, replaced: false };
}

/** The first missed entry, remembered by its key and its time. */
export interface FirstMissed {
  key: string;
  at: number;
}

export const firstMissedOf = (e: ChatEntry): FirstMissed => ({ key: entryKey(e), at: e.at });

/**
 * The friends' entries from the first missed one on, and the one to jump to. If the first missed
 * entry was trimmed from the front (the chat keeps 500), the ones sent since it are still missed:
 * count those, which leaves out file cards kept from before.
 */
export function missed(chat: readonly ChatEntry[], own: ReadonlySet<string>, first: FirstMissed | null): { count: number; target: ChatEntry | null } {
  if (first === null) return { count: 0, target: null };
  const index = chat.findIndex((e) => entryKey(e) === first.key);
  const rest = (index === -1 ? chat.filter((e) => e.at >= first.at) : chat.slice(index)).filter((e) => !own.has(e.from));
  return { count: rest.length, target: rest[0] ?? null };
}
