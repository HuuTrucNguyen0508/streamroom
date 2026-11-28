// Wording for the leave check and the share-strain note, kept apart so it can be tested.

import type { PresetId } from "../../shared/protocol.ts";
import type { CallView, ShareStrainView } from "../rtc/call.ts";
import { PRESETS } from "../rtc/presets.ts";

/** "Sam", "Sam and Ana", "Sam, Ana and Lee". */
export function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Friends still getting a file from this tab, and how many files: leaving or reloading cuts them off. */
export function downloading(view: Pick<CallView, "transfers" | "members">): { names: string[]; files: number } {
  const here = new Set(view.members.map((m) => m.id));
  const ids = new Set<string>();
  let files = 0;
  for (const sends of view.transfers.outgoing.values()) {
    const open = sends.filter((s) => s.phase !== "delivered" && here.has(s.to));
    if (open.length) files++;
    for (const s of open) ids.add(s.to);
  }
  return { names: view.members.filter((m) => ids.has(m.id)).map((m) => m.name), files };
}

export function leaveNote({ names, files }: { names: string[]; files: number }): string {
  const one = names.length === 1;
  return `${listNames(names)} ${one ? "is" : "are"} still downloading your ${files > 1 ? "files" : "file"}. Leaving now stops ${one && files <= 1 ? "the download" : "the downloads"}.`;
}

/** The problem to show: the one raised last, or the other if that one was cleared. */
export function latestNotice(last: "error" | "notice", error: string | null, errorSeq: number, notice: string | null, noticeSeq: number): { text: string; key: string } | null {
  const fromError = error ? { text: error, key: `error ${errorSeq}` } : null;
  const fromCall = notice ? { text: notice, key: `notice ${noticeSeq}` } : null;
  return last === "error" ? (fromError ?? fromCall) : (fromCall ?? fromError);
}

export function strainNote(strain: ShareStrainView, preset: PresetId): string {
  const who = strain.everyone && strain.names.length > 1 ? "Your friends" : listNames(strain.names);
  const one = strain.names.length === 1;
  const label = PRESETS[preset].label;
  // "bandwidth" covers a slow connection and the preset's own bitrate cap alike, so don't blame either.
  const cause = strain.reason === "cpu" ? `this computer can't encode ${label} fast enough` : `${label} needs more than can be sent right now`;
  const help = strain.lower.length ? "" : strain.reason === "cpu" ? " Closing other heavy apps can help." : " Sharing a smaller window can help.";
  return `${who} ${one ? "gets" : "get"} your share at lower quality, because ${cause}.${help}`;
}
