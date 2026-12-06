// The room's shared board on this tab: one Yjs document holding the checklist and the notes.
// Local edits go out as updates, batched while typing. Every local update is also logged, so
// after a drop the server gets whatever it missed, and edits made offline merge in.

import * as Y from "yjs";
import {
  BOARD_BURST,
  BOARD_REFILL_MS,
  MAX_BOARD_ITEMS,
  MAX_BOARD_UPDATE_BYTES,
  MAX_ITEM_TEXT,
  MAX_NOTES,
  fromBase64,
  toBase64,
} from "../../shared/board.ts";
import { MAX_NAME_LENGTH, randomId } from "../../shared/protocol.ts";
import { TokenBucket } from "./bucket.ts";

export interface BoardItem {
  id: string;
  text: string;
  done: boolean;
  /** Who ticked it, by name, so an export reads well. */
  doneBy: string | null;
  /** Who added it. */
  by: string;
}

export interface BoardContent {
  /** In list order. */
  items: BoardItem[];
  notes: string;
}

/** Why a local edit was refused. */
export type BoardRefusal = "empty" | "too_many_items" | "item_too_long" | "notes_too_long";

export const REFUSALS: Record<BoardRefusal, string> = {
  empty: "Write something before adding it.",
  too_many_items: `The checklist holds ${MAX_BOARD_ITEMS} items. Remove one to add another.`,
  item_too_long: `An item can be ${MAX_ITEM_TEXT} characters long.`,
  notes_too_long: `Notes can be ${MAX_NOTES.toLocaleString("en")} characters long.`,
};

/** One change to the notes text, as Yjs describes it. */
export type NotesDelta = { insert?: string | object; retain?: number; delete?: number }[];

/** A friend's change to the notes: the text before and after, and what happened in between. */
export interface NotesChange {
  before: string;
  after: string;
  delta: NotesDelta;
}

/** Whatever the server sends arrives with this origin; everything else is ours. */
const REMOTE = Symbol("remote");
const BASELINE = Symbol("baseline");
/** Typing is gathered this long before it goes out. */
export const BOARD_FLUSH_MS = 100;
/** Pasted notes are inserted this many characters at a time, so every update fits the wire. */
const NOTES_CHUNK = 4000;
/** The log is merged down once it holds this many updates. */
const LOG_COMPACT_AT = 64;

export interface BoardOptions {
  /** Sends one update to the room. */
  send(update: string): void;
  /** The board changed; `remote` when the change came from someone else. */
  changed(remote: boolean): void;
  /** Our name, stamped on items we add or tick. */
  name(): string;
}

export class Board {
  private doc = new Y.Doc();
  /** The room lifetime this document belongs to (`joined.boardEpoch`), null before the first join. */
  private epoch: string | null = null;
  private online = false;
  /** Every update we made in this epoch, merged down now and then. The server may have missed any of them. */
  private log: Uint8Array[] = [];
  /** Updates waiting to go out. */
  private outbox: Uint8Array[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** A little under the server's limit, so the server never has to refuse us. */
  private readonly bucket = new TokenBucket(BOARD_BURST - 2, BOARD_REFILL_MS + 10);
  private snapshot: BoardContent = { items: [], notes: "" };
  private readonly notesListeners = new Set<(change: NotesChange) => void>();

  constructor(private readonly options: BoardOptions) {
    this.attach();
  }

  get content(): BoardContent {
    return this.snapshot;
  }

  // ---------------------------------------------------------------------------
  // Sync

  /**
   * In the room, with its whole board. A new epoch (or the first join) means a room we haven't
   * seen: its board replaces ours. The same epoch means we're back after a drop: merge both ways.
   */
  joined(board: string, epoch: string): boolean {
    const state = fromBase64(board);
    const reset = epoch !== this.epoch;
    if (reset) {
      this.epoch = epoch;
      this.replaceDoc();
    }
    this.online = true;
    this.outbox = [];
    if (state === null) return reset;
    try {
      Y.applyUpdate(this.doc, state, reset ? BASELINE : REMOTE);
    } catch (err) {
      console.warn("board: unreadable state from the server", err);
      return reset;
    }
    const known = Y.encodeStateVectorFromUpdate(state);
    this.outbox = this.log.map((u) => Y.diffUpdate(u, known)).filter(hasContent);
    this.flush();
    return reset;
  }

  /** The socket dropped. Edits stay here and go out after the next `joined`. */
  offline(): void {
    this.online = false;
    this.outbox = [];
    this.clearTimer();
  }

  /** A friend's update, relayed by the server. */
  receive(update: string): void {
    const bytes = fromBase64(update);
    if (bytes === null) return;
    try {
      Y.applyUpdate(this.doc, bytes, REMOTE);
    } catch (err) {
      console.warn("board: unreadable update", err);
    }
  }

  close(): void {
    this.offline();
    this.notesListeners.clear();
  }

  /**
   * Called with each friend's change to the notes as it lands, before anything re-renders, so a text
   * box can keep its caret where it was.
   */
  onRemoteNotes(fn: (change: NotesChange) => void): () => void {
    this.notesListeners.add(fn);
    return () => this.notesListeners.delete(fn);
  }

  private replaceDoc(): void {
    this.doc.destroy();
    this.doc = new Y.Doc();
    this.log = [];
    this.attach();
    this.refresh();
  }

  private attach(): void {
    const doc = this.doc;
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (doc !== this.doc) return;
      const remote = origin === REMOTE;
      if (!remote && origin !== BASELINE) this.record(update);
      this.refresh();
      this.options.changed(remote);
    });
    this.notesText().observe((event) => {
      if (doc !== this.doc || event.transaction.origin !== REMOTE) return;
      // Observers run before the update event refreshes the snapshot, so it still holds the old text.
      const change = { before: this.snapshot.notes, after: event.target.toString(), delta: event.delta as NotesDelta };
      for (const fn of this.notesListeners) fn(change);
    });
  }

  private record(update: Uint8Array): void {
    this.log.push(update);
    if (this.log.length >= LOG_COMPACT_AT) this.log = packed(this.log);
    if (!this.online) return;
    this.outbox.push(update);
    this.timer ??= setTimeout(() => {
      this.timer = null;
      this.flush();
    }, BOARD_FLUSH_MS);
  }

  private flush(): void {
    if (!this.online) return;
    this.outbox = packed(this.outbox);
    while (this.outbox.length > 0) {
      if (!this.bucket.take()) {
        this.timer ??= setTimeout(() => {
          this.timer = null;
          this.flush();
        }, BOARD_REFILL_MS + 10);
        return;
      }
      const update = this.outbox.shift()!;
      if (update.byteLength > MAX_BOARD_UPDATE_BYTES) console.warn("board: an update too big to send was kept on this tab");
      else this.options.send(toBase64(update));
    }
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // ---------------------------------------------------------------------------
  // Reading

  private itemsArray(): Y.Array<Y.Map<unknown>> {
    return this.doc.getArray("items");
  }

  private notesText(): Y.Text {
    return this.doc.getText("notes");
  }

  /** Items in list order, paired with the maps that hold them. Anything malformed is skipped. */
  private ordered(): { item: BoardItem; pos: number; map: Y.Map<unknown> }[] {
    const out: { item: BoardItem; pos: number; map: Y.Map<unknown> }[] = [];
    for (const map of this.itemsArray()) {
      if (!(map instanceof Y.Map)) continue;
      const item = readItem(map);
      if (item) out.push({ item, pos: finite(map.get("pos")), map });
    }
    return out.sort((a, b) => a.pos - b.pos || (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0));
  }

  private refresh(): void {
    this.snapshot = { items: this.ordered().map((o) => o.item), notes: this.notesText().toString() };
  }

  private find(id: string): Y.Map<unknown> | undefined {
    return this.ordered().find((o) => o.item.id === id)?.map;
  }

  // ---------------------------------------------------------------------------
  // Editing. Each returns why it was refused, or null.

  addItem(raw: string): BoardRefusal | null {
    const text = oneLine(raw).trim();
    if (text.length === 0) return "empty";
    if (text.length > MAX_ITEM_TEXT) return "item_too_long";
    const list = this.ordered();
    if (list.length >= MAX_BOARD_ITEMS) return "too_many_items";
    const map = new Y.Map<unknown>();
    const fields: Record<string, unknown> = { id: randomId(9), text, done: false, doneBy: null, by: this.who(), pos: (list.at(-1)?.pos ?? 0) + 1 };
    for (const [key, value] of Object.entries(fields)) map.set(key, value);
    this.itemsArray().push([map]);
    return null;
  }

  setItemText(id: string, raw: string): BoardRefusal | null {
    const text = oneLine(raw);
    if (text.length > MAX_ITEM_TEXT) return "item_too_long";
    const map = this.find(id);
    if (map && map.get("text") !== text) map.set("text", text);
    return null;
  }

  setDone(id: string, done: boolean): void {
    const map = this.find(id);
    if (!map) return;
    this.doc.transact(() => {
      map.set("done", done);
      map.set("doneBy", done ? this.who() : null);
    });
  }

  remove(id: string): void {
    const array = this.itemsArray();
    const map = this.find(id);
    for (let i = 0; i < array.length; i++) {
      if (array.get(i) === map) return array.delete(i, 1);
    }
  }

  /**
   * Moves an item one place up (-1) or down (1). Items keep their place in a number between their
   * neighbours', so two people moving things at once never duplicate or lose one.
   */
  move(id: string, by: -1 | 1): void {
    let list = this.ordered();
    const from = list.findIndex((o) => o.item.id === id);
    const to = from + by;
    if (from === -1 || to < 0 || to >= list.length) return;
    this.doc.transact(() => {
      let pos = between(list, from, to);
      if (pos === null) {
        // Out of room between two neighbours: space everything out again.
        list.forEach((o, i) => o.map.set("pos", i + 1));
        list = this.ordered();
        pos = between(list, from, to)!;
      }
      list[from]!.map.set("pos", pos);
    });
  }

  /** Takes the textarea's whole new value and applies just what changed. */
  editNotes(next: string): BoardRefusal | null {
    const text = this.notesText();
    const current = text.toString();
    if (next === current) return null;
    if (next.length > MAX_NOTES && next.length > current.length) return "notes_too_long";
    let start = 0;
    while (start < current.length && start < next.length && current[start] === next[start]) start++;
    let end = 0;
    while (end < current.length - start && end < next.length - start && current[current.length - 1 - end] === next[next.length - 1 - end]) end++;
    // Never split a surrogate pair: back the common prefix and suffix off one if they would.
    if (start > 0 && isHighSurrogate(current.charCodeAt(start - 1))) start--;
    if (end > 0 && isLowSurrogate(current.charCodeAt(current.length - end))) end--;
    const removed = current.length - start - end;
    const inserted = next.slice(start, next.length - end);
    if (removed > 0) text.delete(start, removed);
    for (let at = 0; at < inserted.length; ) {
      let size = Math.min(NOTES_CHUNK, inserted.length - at);
      if (at + size < inserted.length && isHighSurrogate(inserted.charCodeAt(at + size - 1))) size--;
      text.insert(start + at, inserted.slice(at, at + size));
      at += size;
    }
    return null;
  }

  private who(): string {
    return this.options.name().slice(0, MAX_NAME_LENGTH);
  }
}

/** Where a caret at `index` belongs after `delta`. Text inserted right at the caret goes after it. */
export function mapIndex(index: number, delta: NotesDelta): number {
  let at = 0;
  let mapped = index;
  for (const op of delta) {
    if (at >= index) break;
    if (op.retain !== undefined) at += op.retain;
    else if (op.delete !== undefined) {
      mapped -= Math.min(op.delete, index - at);
      at += op.delete;
    } else if (op.insert !== undefined) mapped += typeof op.insert === "string" ? op.insert.length : 1;
  }
  return mapped;
}

/** The board as Markdown: a title, the checklist, then the notes. */
export function boardMarkdown(title: string, content: BoardContent): string {
  const lines = [`# ${markdownText(title)}`, ""];
  for (const item of content.items) {
    lines.push(`- [${item.done ? "x" : " "}] ${markdownText(item.text)}${item.done && item.doneBy ? ` (ticked by ${markdownText(item.doneBy)})` : ""}`);
  }
  if (content.items.length > 0) lines.push("");
  lines.push("## Notes", "");
  if (content.notes.trim() !== "") lines.push(content.notes.replace(/\s+$/, ""), "");
  return lines.join("\n");
}

function markdownText(text: string): string {
  return oneLine(text).replace(/[\\`*_{}\[\]()<>#+!|~&]/g, "\\$&");
}

function readItem(map: Y.Map<unknown>): BoardItem | null {
  const { id, text, done, doneBy, by } = map.toJSON() as Record<string, unknown>;
  if (typeof id !== "string" || typeof text !== "string") return null;
  const name = (v: unknown) => (typeof v === "string" && v !== "" ? v.slice(0, MAX_NAME_LENGTH) : null);
  return { id, text: oneLine(text).slice(0, MAX_ITEM_TEXT), done: done === true, doneBy: done === true ? name(doneBy) : null, by: name(by) ?? "" };
}

/** The position halfway between where an item moving from `from` to `to` lands, or null when there's no room left. */
function between(list: { pos: number }[], from: number, to: number): number | null {
  const lo = to < from ? list[to - 1]?.pos : list[to]!.pos;
  const hi = to < from ? list[to]!.pos : list[to + 1]?.pos;
  const pos = lo === undefined ? hi! - 1 : hi === undefined ? lo + 1 : (lo + hi) / 2;
  return pos === lo || pos === hi ? null : pos;
}

/** Groups updates into as few as fit under the wire limit each. */
function packed(updates: Uint8Array[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  let group: Uint8Array[] = [];
  let size = 0;
  const close = () => {
    if (group.length === 0) return;
    const merged = group.length === 1 ? group[0]! : Y.mergeUpdates(group);
    if (merged.byteLength <= MAX_BOARD_UPDATE_BYTES) out.push(merged);
    else out.push(...group);
    group = [];
    size = 0;
  };
  for (const u of updates) {
    if (size + u.byteLength > MAX_BOARD_UPDATE_BYTES - 256) close();
    group.push(u);
    size += u.byteLength;
  }
  close();
  return out;
}

function hasContent(update: Uint8Array): boolean {
  const { structs, ds } = Y.decodeUpdate(update);
  return structs.length > 0 || ds.clients.size > 0;
}

function oneLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ");
}

function finite(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
