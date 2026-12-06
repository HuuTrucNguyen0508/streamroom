// The room's shared board on this tab: one Yjs document holding the checklist and the notes.
// Local edits go out in order, batched while typing. The queue retains updates until the server
// acknowledges them, including edits made while the socket is down.

import * as Y from "yjs";
import {
  BOARD_REFILL_MS,
  MAX_BOARD_ITEMS,
  MAX_BOARD_POSITION,
  MAX_BOARD_UPDATE_BYTES,
  MAX_ITEM_TEXT,
  MAX_NOTES,
  fromBase64,
  toBase64,
} from "../../shared/board.ts";
import { MAX_NAME_LENGTH, randomId, type BoardReply, type BoardUpdate } from "../../shared/protocol.ts";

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
export type BoardRefusal = "empty" | "too_many_items" | "item_too_long" | "notes_too_long" | "order_too_long" | "sync_pending";

export const REFUSALS: Record<BoardRefusal, string> = {
  empty: "Write something before adding it.",
  too_many_items: `The checklist holds ${MAX_BOARD_ITEMS} items. Remove one to add another.`,
  item_too_long: `An item can be ${MAX_ITEM_TEXT} characters long.`,
  notes_too_long: `Notes can be ${MAX_NOTES.toLocaleString("en")} characters long.`,
  order_too_long: "The checklist has reached its ordering limit here.",
  sync_pending: "Too many changes are waiting to sync. Try again once they're shared.",
};

/** One change to the notes text, as Yjs describes it. */
export type NotesDelta = { insert?: string | object; retain?: number; delete?: number }[];

/** A friend's change to the notes: the text before and after, and what happened in between. */
export interface NotesChange {
  before: string;
  after: string;
  delta: NotesDelta;
}

const REMOTE = Symbol("remote");
const BASELINE = Symbol("baseline");
/** Typing is gathered this long before it goes out. */
export const BOARD_FLUSH_MS = 100;
/** Pasted notes are inserted this many characters at a time, so every update fits the wire. */
const NOTES_CHUNK = 4000;
/** A fragmented note can require a separate encoded delete range for each character. */
const NOTES_DELETE_CHUNK = 512;
const RETRY_MS = BOARD_REFILL_MS + 10;
export const MAX_BOARD_PENDING_BYTES = 1024 * 1024;

interface LocalEdit {
  description: string;
}

interface QueuedUpdate {
  edit: LocalEdit;
  bytes: Uint8Array;
}

export interface BoardOptions {
  /** Sends one update to the room. */
  send(update: BoardUpdate): void;
  /** The board changed; `remote` when the change came from someone else. */
  changed(remote: boolean): void;
  notice(message: string): void;
  /** Our name, stamped on items we add or tick. */
  name(): string;
}

export class Board {
  private doc = new Y.Doc();
  /** The room lifetime this document belongs to (`joined.boardEpoch`), null before the first join. */
  private epoch: string | null = null;
  private online = false;
  private queue: QueuedUpdate[] = [];
  private queuedBytes = 0;
  private batch: { count: number; message: BoardUpdate } | null = null;
  private seq = 0;
  private awaitingReply = false;
  private retrying = false;
  private blocked = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private snapshot: BoardContent = { items: [], notes: "" };
  private readonly notesListeners = new Set<(change: NotesChange) => void>();

  constructor(private readonly options: BoardOptions) {
    this.attach();
  }

  get content(): BoardContent {
    return this.snapshot;
  }

  get pending(): boolean {
    return this.queue.length > 0 && (!this.online || this.retrying || this.blocked);
  }

  // ---------------------------------------------------------------------------
  // Sync

  /**
   * In the room, with its whole board. A new epoch (or the first join) means a room we haven't
   * seen: its board replaces ours. The same epoch means we're back after a drop: merge both ways.
   */
  joined(board: string, epoch: string): boolean {
    this.clearTimer();
    this.awaitingReply = false;
    this.retrying = false;
    const reset = epoch !== this.epoch;
    if (reset) {
      const lostEdits = this.epoch !== null && this.queue.length > 0;
      this.epoch = epoch;
      this.replaceDoc();
      if (lostEdits) this.options.notice("The room restarted before your board changes were shared.");
    }
    this.online = true;
    if (this.apply(board, reset ? BASELINE : REMOTE)) this.flush();
    return reset;
  }

  /** The socket dropped. Edits stay here and go out after the next `joined`. */
  offline(): void {
    this.online = false;
    this.awaitingReply = false;
    this.clearTimer();
    if (this.pending) this.options.changed(false);
  }

  /** A friend's update, relayed by the server. */
  receive(update: string): void {
    this.apply(update, REMOTE);
  }

  private apply(update: string, origin: typeof REMOTE | typeof BASELINE): boolean {
    const bytes = fromBase64(update);
    if (bytes === null) return false;
    try {
      Y.applyUpdate(this.doc, bytes, origin);
      return true;
    } catch (err) {
      console.warn("board: unreadable update", err);
      return false;
    }
  }

  reply(reply: BoardReply): void {
    if (!this.awaitingReply || this.batch?.message.seq !== reply.seq) return;
    const before = this.pending;
    this.awaitingReply = false;
    if (reply.code === "board_slow_down") {
      this.retrying = true;
      this.clearTimer();
      this.schedule(RETRY_MS);
    } else {
      const { count } = this.batch;
      this.batch = null;
      this.retrying = false;
      if (reply.code === "ok") {
        for (const { bytes } of this.queue.splice(0, count)) this.queuedBytes -= bytes.byteLength;
      } else {
        this.resync(reply.board, count, reply.message);
      }
      this.schedule(0);
    }
    if (before !== this.pending) this.options.changed(false);
  }

  private resync(board: string, refusedCount: number, message: string): void {
    const previousQueue = this.queue;
    const refused = new Set(previousQueue.slice(0, refusedCount).map(({ edit }) => edit));
    const later = previousQueue.slice(refusedCount);
    this.replaceDoc();
    this.apply(board, BASELINE);
    const known = Y.decodeStateVector(Y.encodeStateVector(this.doc));
    // Later structs may depend on the missing clock range. Whole deletions of known data
    // can still be applied independently, including after this tab gets a new client ID.
    const discarded = new Set(refused);
    for (const { edit, bytes } of later) {
      if (!isKnownDeletion(bytes, known)) discarded.add(edit);
    }
    for (const { edit, bytes } of later) {
      if (discarded.has(edit)) continue;
      Y.applyUpdate(this.doc, bytes, BASELINE);
      this.record(bytes, edit);
    }
    const changes = [...new Set([...discarded].map((edit) => edit.description))];
    const others = changes.length - 1;
    const extra = others > 0 ? ` and ${others} other board ${others === 1 ? "change" : "changes"}` : "";
    this.options.notice(`Couldn't share ${changes[0]}${extra}. ${message}`);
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
    this.queue = [];
    this.queuedBytes = 0;
    this.batch = null;
    this.blocked = false;
    this.attach();
    this.refresh();
  }

  private attach(): void {
    const doc = this.doc;
    doc.on("update", (update: Uint8Array, origin: LocalEdit | symbol) => {
      if (doc !== this.doc) return;
      if (typeof origin === "object") this.record(update, origin);
      this.refresh();
      if (origin !== BASELINE) this.options.changed(origin === REMOTE);
    });
    this.notesText().observe((event) => {
      if (doc !== this.doc || event.transaction.origin !== REMOTE) return;
      // Observers run before the update event refreshes the snapshot, so it still holds the old text.
      const change: NotesChange = { before: this.snapshot.notes, after: event.target.toString(), delta: event.delta };
      for (const fn of this.notesListeners) fn(change);
    });
  }

  private record(bytes: Uint8Array, edit: LocalEdit): void {
    this.queue.push({ bytes, edit });
    this.queuedBytes += bytes.byteLength;
    this.schedule(BOARD_FLUSH_MS);
  }

  private schedule(delay: number): void {
    if (!this.online || this.blocked || this.queue.length === 0 || this.awaitingReply) return;
    this.timer ??= setTimeout(() => {
      this.timer = null;
      this.flush();
    }, delay);
  }

  private flush(): void {
    const first = this.queue[0];
    if (!this.online || this.awaitingReply || this.blocked || !first) return;
    if (!this.batch) {
      const parts: Uint8Array[] = [];
      let size = 0;
      for (const { bytes } of this.queue) {
        if (size + bytes.byteLength > MAX_BOARD_UPDATE_BYTES) break;
        size += bytes.byteLength;
        parts.push(bytes);
      }
      let count = parts.length;
      let bytes = count > 1 ? Y.mergeUpdates(parts) : first.bytes;
      if (bytes.byteLength > MAX_BOARD_UPDATE_BYTES) {
        bytes = first.bytes;
        count = 1;
      }
      if (bytes.byteLength > MAX_BOARD_UPDATE_BYTES) {
        this.blocked = true;
        this.options.notice("Your board change is too large to share and is still on this tab.");
        return;
      }
      this.batch = { count, message: { t: "board", seq: ++this.seq, update: toBase64(bytes) } };
    }
    this.awaitingReply = true;
    this.options.send(this.batch.message);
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
  private ordered(): { item: BoardItem; key: string; map: Y.Map<unknown> }[] {
    const out: { item: BoardItem; key: string; map: Y.Map<unknown> }[] = [];
    for (const map of this.itemsArray()) {
      if (!(map instanceof Y.Map)) continue;
      const item = readItem(map);
      if (item) out.push({ item, key: orderKey(map.get("pos"), item.id), map });
    }
    return out.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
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
    const pos = between(list.at(-1)?.key, undefined);
    if (pos.length > MAX_BOARD_POSITION) return "order_too_long";
    const map = new Y.Map<unknown>();
    const fields = { id: randomId(9), text, done: false, doneBy: null, by: this.who(), pos };
    for (const [key, value] of Object.entries(fields)) map.set(key, value);
    return this.edit(`adding “${text}”`, (write) => write(() => this.itemsArray().push([map])));
  }

  setItemText(id: string, raw: string): BoardRefusal | null {
    const text = oneLine(raw);
    if (text.length > MAX_ITEM_TEXT) return "item_too_long";
    const map = this.find(id);
    if (!map || map.get("text") === text) return null;
    return this.edit(`editing “${map.get("text")}”`, (write) => write(() => map.set("text", text)));
  }

  setDone(id: string, done: boolean): BoardRefusal | null {
    const map = this.find(id);
    if (!map) return null;
    const action = done ? "ticking" : "unticking";
    return this.edit(`${action} “${map.get("text")}”`, (write) => write(() => {
      map.set("done", done);
      map.set("doneBy", done ? this.who() : null);
    }));
  }

  remove(id: string): BoardRefusal | null {
    const array = this.itemsArray();
    const map = this.find(id);
    if (!map) return null;
    for (let i = 0; i < array.length; i++) {
      if (array.get(i) === map) {
        return this.edit(`removing “${map.get("text")}”`, (write) => write(() => array.delete(i, 1)));
      }
    }
    return null;
  }

  /** Moves one item by assigning it a key between its new neighbours. */
  move(id: string, by: -1 | 1): BoardRefusal | null {
    const list = this.ordered();
    const from = list.findIndex((o) => o.item.id === id);
    const to = from + by;
    const moved = list[from];
    if (!moved || to < 0 || to >= list.length) return null;
    const lo = to < from ? list[to - 1]?.key : list[to]?.key;
    const hi = to < from ? list[to]?.key : list[to + 1]?.key;
    const pos = between(lo, hi);
    if (pos.length > MAX_BOARD_POSITION) return "order_too_long";
    return this.edit(`moving “${moved.item.text}”`, (write) => write(() => moved.map.set("pos", pos)));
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
    // Reserve room for the entire edit, including chunks shortened to keep surrogate pairs intact.
    const chunks = Math.ceil(removed / (NOTES_DELETE_CHUNK - 1)) + Math.ceil(inserted.length / (NOTES_CHUNK - 1));
    return this.edit("your notes edit", (write) => {
      for (let at = 0; at < removed; ) {
        let size = Math.min(NOTES_DELETE_CHUNK, removed - at);
        if (at + size < removed && isHighSurrogate(current.charCodeAt(start + at + size - 1))) size--;
        write(() => text.delete(start, size));
        at += size;
      }
      for (let at = 0; at < inserted.length; ) {
        let size = Math.min(NOTES_CHUNK, inserted.length - at);
        if (at + size < inserted.length && isHighSurrogate(inserted.charCodeAt(at + size - 1))) size--;
        write(() => text.insert(start + at, inserted.slice(at, at + size)));
        at += size;
      }
    }, chunks * MAX_BOARD_UPDATE_BYTES);
  }

  private edit(
    description: string,
    apply: (write: (change: () => void) => void) => void,
    budget = MAX_BOARD_UPDATE_BYTES,
  ): BoardRefusal | null {
    if (this.blocked || this.queuedBytes + budget > MAX_BOARD_PENDING_BYTES) return "sync_pending";
    const edit = { description };
    apply((change) => this.doc.transact(change, edit));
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
  const header = lines.join("\n");
  if (!content.notes) return header;
  return `${header}\n${content.notes}${content.notes.endsWith("\n") ? "" : "\n"}`;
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

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Include the row ID in the key so even concurrent moves into the same gap leave room. */
function orderKey(pos: unknown, id: string): string {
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

function between(lower: string | undefined, upper: string | undefined): string {
  let prefix = "";
  for (let i = 0; ; i++) {
    const lo = i < (lower?.length ?? 0) ? DIGITS.indexOf(lower!.charAt(i)) : 0;
    const hi = upper === undefined ? DIGITS.length : DIGITS.indexOf(upper.charAt(i));
    if (hi - lo > 1) return prefix + DIGITS.charAt(Math.floor((lo + hi) / 2));
    prefix += DIGITS.charAt(lo);
    if (lo < hi) upper = undefined;
  }
}

function isKnownDeletion(update: Uint8Array, known: Map<number, number>): boolean {
  const { structs, ds } = Y.decodeUpdate(update);
  if (structs.length > 0) return false;
  for (const [client, ranges] of ds.clients) {
    if (ranges.some(({ clock, len }) => clock + len > (known.get(client) ?? 0))) return false;
  }
  return true;
}

function oneLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ");
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
