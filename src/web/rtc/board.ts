// The room's shared board on this tab: one Yjs document holding the checklist and the notes.
// Local edits go out in order, batched while typing. The queue retains updates until the server
// acknowledges them, including edits made while the socket is down.

import * as Y from "yjs";
import {
  BOARD_REFILL_MS,
  MAX_BOARD_ITEMS,
  MAX_BOARD_POSITION,
  MAX_BOARD_SPLIT_PIECES,
  MAX_BOARD_UPDATE_BYTES,
  MAX_BOARD_UPDATE_DELETE_RANGES,
  MAX_BOARD_UPDATE_STRUCTS,
  MAX_ITEM_TEXT,
  MAX_NOTES,
  MAX_TEXT_ANCESTRY,
  fromBase64,
  orderKey,
  toBase64,
} from "../../shared/board.ts";
import { MAX_NAME_LENGTH, cleanName, randomId, type BoardReply, type BoardSnapshot, type BoardUpdate } from "../../shared/protocol.ts";
import {
  BALLOT_PREFIX,
  MAX_VOTES,
  MAX_VOTE_OPTION,
  MAX_VOTE_OPTIONS,
  MAX_VOTE_QUESTION,
  MIN_VOTE_OPTIONS,
  type Ballot,
  type VoteOptionSpec,
} from "../../shared/votes.ts";

export interface BoardItem {
  id: string;
  text: string;
  done: boolean;
  /** Who ticked it, by name, so an export reads well. */
  doneBy: string | null;
  /** Who added it. */
  by: string;
}

export interface VoteOption {
  id: string;
  text: string;
  /** Names of everyone who picked it, sorted. */
  voters: string[];
}

export interface BoardVote {
  id: string;
  question: string;
  options: VoteOption[];
  /** Who started it. */
  by: string;
  /** You started it, so you may close it, or remove it while it's open. */
  mine: boolean;
  closed: boolean;
  closedBy: string | null;
  /** The option you picked, if any. */
  choice: string | null;
  total: number;
}

export interface BoardContent {
  /** In list order. */
  items: BoardItem[];
  notes: string;
  /** Newest first. */
  votes: BoardVote[];
}

/** Why a local edit was refused. */
export type BoardRefusal =
  | "empty" | "too_many_items" | "item_too_long" | "item_gone" | "move_lost" | "notes_too_long" | "order_too_long" | "sync_pending" | "split_unsupported"
  | "no_question" | "vote_too_long" | "vote_options" | "too_many_votes" | "vote_closed" | "vote_gone" | "ballot_changed" | "not_yours" | "no_voter";

export const REFUSALS: Record<BoardRefusal, string> = {
  empty: "Write something before adding it.",
  too_many_items: `The checklist holds ${MAX_BOARD_ITEMS} items. Remove one to add another.`,
  item_too_long: `An item can be ${MAX_ITEM_TEXT} characters long.`,
  item_gone: "That checklist item was removed.",
  move_lost: "Couldn't move that item.",
  notes_too_long: `Notes can be ${MAX_NOTES.toLocaleString("en")} characters long.`,
  order_too_long: "The checklist has reached its ordering limit here.",
  sync_pending: "Too many changes are waiting to sync. Try again once they're shared.",
  split_unsupported: "This room's server doesn't support large notes edits yet. Your text is saved in Unshared notes draft.",
  no_question: "Ask a question before starting the vote.",
  vote_too_long: `A question can be ${MAX_VOTE_QUESTION} characters long, and an option ${MAX_VOTE_OPTION}.`,
  vote_options: `A vote needs ${MIN_VOTE_OPTIONS} to ${MAX_VOTE_OPTIONS} different options.`,
  too_many_votes: `The board holds ${MAX_VOTES} votes. Remove one to start another.`,
  vote_closed: "That vote has closed.",
  vote_gone: "That vote was removed.",
  ballot_changed: "Your vote wasn't taken back because another tab changed it.",
  not_yours: "Only the person who started this vote, or the host, can do that.",
  no_voter: "This room's server doesn't take votes yet.",
};

/** One change to the notes text, as Yjs describes it. */
export type NotesDelta = { insert?: string | object; retain?: number; delete?: number }[];

/** A friend's change to the notes: the text before and after, and what happened in between. */
export interface NotesChange {
  before: string;
  after: string;
  delta: NotesDelta;
}

/** Typing is gathered this long before it goes out. */
export const BOARD_FLUSH_MS = 100;
export const BOARD_ACK_MS = 10_000;
export const BOARD_SAVING_MS = 2_000;
export const MAX_BOARD_PENDING_BYTES = 1024 * 1024;

type Action =
  | { kind: "add"; item: BoardItem; tv?: string }
  | { kind: "text"; id: string; text: string; tv: string; base?: string; baseTv?: string | null }
  | { kind: "tick"; id: string; done: boolean; doneBy: string | null }
  | { kind: "remove"; id: string }
  | { kind: "move"; id: string; text: string; before: string | undefined; after: string | undefined }
  | {
    kind: "notes";
    base: string;
    splice: TextSplice;
    attempted?: string;
    splitGroup?: string;
    splitIndex?: number;
    splitCount?: number;
    groupAction?: { base: string; splice: TextSplice; attempted: string };
  }
  | { kind: "vote"; id: string; question: string; options: VoteOptionSpec[] }
  | { kind: "ballot"; vote: string; option: string | null; ver?: string; replacedVer?: string | null; identity?: string; expectedVer?: string | null }
  | { kind: "close"; vote: string; identity?: string }
  | { kind: "unvote"; vote: string; identity?: string };

type VoteAction = Extract<Action, { kind: "vote" | "ballot" | "close" | "unvote" }>;

const VOTE_EDITS: Record<VoteAction["kind"], string> = {
  vote: "your new vote",
  ballot: "your vote",
  close: "closing the vote",
  unvote: "removing the vote",
};

const isVoteAction = (action: Action): action is VoteAction => action.kind in VOTE_EDITS;

export interface TextSplice {
  start: number;
  removed: number;
  inserted: string;
}

interface QueuedUpdate {
  action: Action;
  bytes: Uint8Array;
  structs: number;
  deleteRanges: number;
}

export interface BoardDraft {
  id: number;
  text: string;
}

export interface VoteDraft {
  id: number;
  question: string;
  options: string[];
}

/** Vote changes and split pieces go one to a batch; checklist edits batch per row so one removed row drops nothing else. */
function batchKind(action: Action): string {
  if (action.kind === "notes") {
    if (action.splitGroup !== undefined) return "split";
    return action.splice.inserted.length > action.splice.removed ? "grow-notes" : "notes";
  }
  if (isVoteAction(action)) return "vote";
  if (action.kind === "add") return "add";
  return `item:${action.id}`;
}

/**
 * Treat an unsent cast followed by its own take-back as a cancellation, rebasing the take-back onto
 * the ballot version the cancelled cast originally replaced so it cannot overwrite a newer sibling.
 */
function cancelUnsentBallots(actions: readonly Action[]): { actions: Action[]; cancelled: boolean } {
  const out: Action[] = [];
  let cancelled = false;
  for (const action of actions) {
    if (action.kind === "ballot" && action.option === null && action.expectedVer !== undefined) {
      let expectedVer: string | null = action.expectedVer;
      while (expectedVer !== null) {
        let match = -1;
        for (let i = out.length - 1; i >= 0; i--) {
          const prev = out[i]!;
          if (prev.kind === "ballot" && prev.vote === action.vote && prev.option !== null && prev.ver === expectedVer) {
            match = i;
            break;
          }
        }
        if (match === -1) break;
        const dropped = out.splice(match, 1)[0] as Extract<Action, { kind: "ballot" }>;
        expectedVer = dropped.replacedVer ?? null;
        cancelled = true;
      }
      out.push(expectedVer === action.expectedVer ? action : { ...action, expectedVer });
      continue;
    }
    out.push(action);
  }
  return { actions: out, cancelled };
}

export interface BoardOptions {
  /** Sends one update to the room. */
  send(update: BoardUpdate): void;
  /** The board changed; `remote` when the change came from someone else. */
  changed(remote: boolean): void;
  notice(message: string): void;
  /** Our name, stamped on items we add or tick. */
  name(): string;
  /** The key our ballots are stored under in this room; see `voterKey`. Without one we can't vote. */
  voter?(): string | null;
  /** We're the host, so we may close or remove anyone's vote. */
  host?(): boolean;
}

export class Board {
  readonly writerId = randomId(16);
  private doc = new Y.Doc();
  /** Run edits here first so queue admission cannot leave unshareable structs in the live doc. */
  private staging = new Y.Doc();
  private epoch: string | null = null;
  private generation = 0;
  private cleared = 0;
  private online = false;
  private queue: QueuedUpdate[] = [];
  private queuedBytes = 0;
  private batch: { count: number; message: BoardUpdate } | null = null;
  private seq = 0;
  private retrying = false;
  private saving = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private savingTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshot: BoardContent = { items: [], notes: "", votes: [] };
  private readonly notesListeners = new Set<(change: NotesChange) => void>();
  private drafts: BoardDraft[] = [];
  private itemDrafts: BoardDraft[] = [];
  private voteDrafts: VoteDraft[] = [];
  private uncertainVoteIds: string[] = [];
  private uncertainIntended = new Map<string, string>();
  private ackedItemText = new Map<string, { tv: string; text: string }>();
  private ownItemTv = new Map<string, string>();
  private ballotRev: number | null = null;
  private splitStaging = false;
  private draftId = 0;

  constructor(private readonly options: BoardOptions) {}

  get content(): BoardContent {
    return this.snapshot;
  }

  get clearGeneration(): number {
    return this.cleared;
  }

  get pending(): boolean {
    return this.queue.length > 0 && (!this.online || this.retrying || this.saving);
  }

  get unsent(): boolean {
    return this.queue.length > 0;
  }

  get refusedNotes(): readonly BoardDraft[] {
    return this.drafts;
  }

  get refusedItems(): readonly BoardDraft[] {
    return this.itemDrafts;
  }

  get refusedVotes(): readonly VoteDraft[] {
    return this.voteDrafts;
  }

  get uncertainVotes(): readonly string[] {
    return this.uncertainVoteIds;
  }

  dismissUncertainVote(id: string): void {
    this.uncertainIntended.delete(id);
    const next = this.uncertainVoteIds.filter((vote) => vote !== id);
    if (next.length === this.uncertainVoteIds.length) return;
    this.uncertainVoteIds = next;
    this.options.changed(false);
  }

  dismissRefusedNotes(id: number): void {
    this.drafts = this.drafts.filter((draft) => draft.id !== id);
    this.options.changed(false);
  }

  dismissRefusedItem(id: number): void {
    this.itemDrafts = this.itemDrafts.filter((draft) => draft.id !== id);
    this.options.changed(false);
  }

  dismissRefusedVote(id: number): void {
    this.voteDrafts = this.voteDrafts.filter((draft) => draft.id !== id);
    this.options.changed(false);
  }

  keepNotesDraft(text: string, notice?: string): void {
    this.drafts = [...this.drafts, { id: ++this.draftId, text }];
    if (notice) this.options.notice(notice);
    else this.options.changed(false);
  }

  keepItemDraft(text: string, notice?: string): void {
    if (text.trim().length > 0) this.itemDrafts = [...this.itemDrafts, { id: ++this.draftId, text }];
    if (notice) this.options.notice(notice);
    else this.options.changed(false);
  }

  /** A new epoch is a new room. A new generation is the same board with fresh Yjs history. */
  joined(epoch: string, snapshot: BoardSnapshot & { splitStaging?: boolean }): boolean {
    this.clearTimer();
    this.retrying = false;
    this.online = true;
    this.splitStaging = snapshot.splitStaging === true;
    const first = this.epoch === null;
    const reset = epoch !== this.epoch;
    const settled = this.settledFor(this.batch, snapshot.settled);
    const batchActions = this.batch ? this.queue.slice(0, this.batch.count).map((q) => q.action) : [];
    const hasUncertainBallot = this.uncertainBallot(this.batch, batchActions, snapshot, false);
    const head = this.queue[0]?.action;
    const hasIncompleteSplit = head?.kind === "notes" && head.splitGroup !== undefined
      && (head.splitIndex !== 0 || this.batch !== null)
      && !(this.batch !== null && head.splitIndex === (head.splitCount ?? 0) - 1 && settled?.code === "ok");
    const hasUnsupportedSplit = !this.splitStaging
      && this.queue.some((q) => q.action.kind === "notes" && q.action.splitGroup !== undefined);
    if (reset) {
      const lostEdits = !first && this.queue.length > 0;
      this.epoch = epoch;
      this.rebase(snapshot, !first, true);
      if (lostEdits) this.options.notice("The room restarted before your board changes were shared.");
    } else if (!this.applyClear(snapshot)) {
      if (snapshot.generation !== this.generation
        || (settled !== null && settled.code !== "ok")
        || hasUncertainBallot
        || hasIncompleteSplit
        || hasUnsupportedSplit
        || (this.queue.length > 0 && this.needsTargetRebase(snapshot))) {
        this.rebase(snapshot);
      } else {
        if (snapshot.ballotRev !== undefined) this.ballotRev = snapshot.ballotRev;
        this.receive(snapshot.board);
      }
    }
    this.flush();
    return reset;
  }

  offline(): void {
    this.online = false;
    this.clearTimer();
    if (this.pending) this.options.changed(false);
  }

  receive(update: string): void {
    const bytes = fromBase64(update);
    if (!bytes) return;
    try {
      Y.applyUpdate(this.staging, bytes);
      const notes = this.doc.getText("notes");
      const before = this.snapshot.notes;
      const observe = (event: Y.YTextEvent) => this.notesChanged(before, event.target.toString(), event.delta);
      const doc = this.doc;
      const changed = () => {
        this.refresh();
        this.options.changed(true);
      };
      notes.observe(observe);
      doc.on("update", changed);
      try {
        Y.applyUpdate(doc, bytes);
      } finally {
        notes.unobserve(observe);
        doc.off("update", changed);
      }
      this.checkAckedItemOverwrites();
    } catch (err) {
      console.warn("board: unreadable update", err);
    }
  }

  receiveSnapshot(snapshot: BoardSnapshot): void {
    if (snapshot.generation <= this.generation) return;
    if (!this.applyClear(snapshot)) this.rebase(snapshot, false, false, true);
    this.schedule(0);
  }

  reply(reply: BoardReply): void {
    if (this.batch?.message.seq !== reply.seq) return;
    const wasPending = this.pending;
    const wasUnsent = this.unsent;
    this.clearTimer();
    this.retrying = reply.code === "board_slow_down";
    if (reply.code === "board_slow_down") {
      this.schedule(BOARD_REFILL_MS + 10);
    } else if (reply.code === "ok") {
      if (reply.ballotRev !== undefined) this.ballotRev = reply.ballotRev;
      const settled = this.queue.splice(0, this.batch.count);
      for (const { bytes } of settled) this.queuedBytes -= bytes.byteLength;
      this.batch = null;
      this.checkSettledTargets(settled.map((s) => s.action));
      this.trackPending();
      this.schedule(0);
    } else {
      if (!this.applyClear(reply)) this.rebase(reply);
      this.schedule(0);
    }
    if (wasPending !== this.pending || wasUnsent !== this.unsent) this.options.changed(false);
  }

  private applyClear(snapshot: BoardSnapshot): boolean {
    if ((snapshot.cleared ?? 0) <= this.cleared) return false;
    const hadEdits = this.unsent;
    this.rebase(snapshot, true, false);
    this.options.notice(hadEdits ? "The host cleared the board. Your pending edits were discarded." : "The host cleared the board.");
    return true;
  }

  private rebase(snapshot: BoardSnapshot, drop = false, baseline = drop, liveSnapshot = false): void {
    const bytes = fromBase64(snapshot.board);
    if (!bytes) return;
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, bytes);
    } catch (err) {
      doc.destroy();
      console.warn("board: unreadable snapshot", err);
      return;
    }
    const before = this.snapshot;
    const batch = drop ? null : this.batch;
    const receipt = snapshot.settled;
    const settled = this.settledFor(batch, receipt);
    const batchActions = batch ? this.queue.slice(0, batch.count).map((q) => q.action) : [];
    const nonFinalSplit = batch?.message.split !== undefined && batch.message.split.index < batch.message.split.count - 1;
    const knownUnapplied = this.batchProvablyUnapplied(batch, snapshot, liveSnapshot);
    const hasUncertainBallot = this.uncertainBallot(batch, batchActions, snapshot, liveSnapshot);
    const inFlight = batch && !settled && !nonFinalSplit
      && ((!knownUnapplied && !receipt && snapshot.generation > batch.message.generation) || hasUncertainBallot)
      ? batchActions
      : [];
    const uncertainKind = inFlight.length > 0
      ? inFlight[0]!.kind === "notes"
        ? "notes"
        : inFlight[0]!.kind === "vote"
          ? "vote"
          : inFlight[0]!.kind === "ballot" && inFlight[0]!.option !== null
            ? "ballot"
            : inFlight[0]!.kind === "add"
              ? "add"
              : inFlight.some((a) => a.kind === "text") && !inFlight.some((a) => a.kind === "remove")
                ? "text"
                : null
      : null;
    const handled = batch && (settled || uncertainKind !== null) ? batch.count : 0;
    const settledOk = batch && settled?.code === "ok" ? this.queue.slice(0, handled).map((q) => q.action) : [];
    const later = drop ? [] : this.queue.slice(handled);
    const { actions: replayActions } = cancelUnsentBallots(later.map((q) => q.action));
    const refusedBatch = handled > 0 && settled && settled.code !== "ok" ? this.queue.slice(0, handled).map((q) => q.action) : [];
    const refused = refusedBatch.at(-1);
    const prevAcked = drop ? new Map<string, { tv: string; text: string }>() : new Map(this.ackedItemText);
    this.clearTimer();
    this.doc.destroy();
    this.staging.destroy();
    this.doc = doc;
    this.staging = new Y.Doc();
    Y.applyUpdate(this.staging, bytes);
    this.generation = snapshot.generation;
    this.cleared = snapshot.cleared ?? 0;
    this.queue = [];
    this.queuedBytes = 0;
    this.batch = null;
    this.retrying = false;
    this.ackedItemText.clear();
    if (drop) {
      this.uncertainVoteIds = [];
      this.uncertainIntended.clear();
      this.ownItemTv.clear();
      this.ballotRev = snapshot.ballotRev ?? null;
    } else {
      if (snapshot.ballotRev !== undefined) this.ballotRev = snapshot.ballotRev;
      for (const id of [...this.ownItemTv.keys()]) {
        if (!this.hasItem(id)) this.ownItemTv.delete(id);
      }
    }
    let draft: Extract<Action, { kind: "notes" }> | undefined;
    const failedSplitGroups = new Set<string>();
    const lostItems = new Map<string, string>();
    const overwrittenItems = new Map<string, string>();
    const lostVotes: Extract<Action, { kind: "vote" }>[] = [];
    for (const action of refusedBatch) {
      if (action.kind === "notes") {
        draft = action;
        if (action.splitGroup !== undefined) failedSplitGroups.add(action.splitGroup);
      } else if (action.kind === "vote") lostVotes.push(action);
      else if (action.kind === "add") {
        if (action.item.text.trim().length > 0) lostItems.set(action.item.id, action.item.text);
      } else if (action.kind === "text") {
        if (action.text.trim().length > 0) lostItems.set(action.id, action.text);
        else lostItems.delete(action.id);
      } else if (action.kind === "remove") {
        lostItems.delete(action.id);
      }
    }
    const refusedItemIds = new Set(lostItems.keys());
    let uncertainNotice: string | null = null;
    if (uncertainKind === "notes") {
      const last = inFlight.at(-1);
      if (last?.kind === "notes") {
        draft = last;
        if (last.splitGroup !== undefined) failedSplitGroups.add(last.splitGroup);
      }
      uncertainNotice = "Couldn't confirm your notes edit. Review it in your unshared drafts.";
    } else if (uncertainKind === "vote") {
      const vote = inFlight[0] as Extract<Action, { kind: "vote" }>;
      if (!this.hasVote(vote.id)) {
        lostVotes.push(vote);
        uncertainNotice = "Couldn't confirm your new vote. Its question and options are restored in the form.";
      }
    } else if (uncertainKind === "ballot") {
      const cast = inFlight[0] as Extract<Action, { kind: "ballot" }>;
      const current = this.ownBallot(cast.vote);
      const superseded = replayActions.some((action) => action.kind === "ballot" && action.vote === cast.vote);
      if (cast.ver !== undefined && current?.ver !== cast.ver) {
        for (let i = 0; i < replayActions.length; i++) {
          const action = replayActions[i]!;
          if (action.kind === "ballot" && action.option === null
            && action.vote === cast.vote && action.expectedVer === cast.ver) {
            replayActions[i] = { ...action, expectedVer: cast.replacedVer ?? null };
          }
        }
      }
      if (!superseded && current?.ver !== cast.ver && current?.option !== cast.option) {
        const vote = this.findVoteIn(this.doc, cast.vote);
        if (!vote) {
          uncertainNotice = "Your vote may not have counted. That vote was removed.";
        } else if (vote.get("closed") === true) {
          uncertainNotice = "Your vote may not have counted. That vote has closed.";
        } else {
          if (!this.uncertainVoteIds.includes(cast.vote)) this.uncertainVoteIds = [...this.uncertainVoteIds, cast.vote];
          if (cast.option !== null) this.uncertainIntended.set(cast.vote, cast.option);
          if (current !== null) {
            const picked = this.voteOptionText(vote, current.option);
            uncertainNotice = picked
              ? `Your vote counts for “${picked}”. Your earlier change couldn't be confirmed.`
              : "Your earlier vote change couldn't be confirmed.";
          } else {
            uncertainNotice = "Your vote may not have counted. Vote again.";
          }
        }
      }
    } else if (uncertainKind === "add" || uncertainKind === "text") {
      const uncertainTexts = new Map<string, { text: string; tv?: string }>();
      for (const action of inFlight) {
        if (action.kind === "add" && !this.hasItem(action.item.id)) {
          if (action.item.text.trim().length > 0) uncertainTexts.set(action.item.id, { text: action.item.text });
        } else if (action.kind === "text") {
          if (action.text.trim().length > 0) uncertainTexts.set(action.id, { text: action.text, tv: action.tv });
          else uncertainTexts.delete(action.id);
        } else if (action.kind === "remove") {
          uncertainTexts.delete(action.id);
        }
      }
      let kept = false;
      for (const [id, entry] of uncertainTexts) {
        const landed = entry.tv !== undefined
          ? this.classifyAckedText(id, { tv: entry.tv, text: entry.text }) === "same"
            || this.classifyAckedText(id, { tv: entry.tv, text: entry.text }) === "sequential"
          : this.itemText(id) === entry.text;
        if (!landed) {
          lostItems.set(id, entry.text);
          kept = true;
        }
      }
      if (kept) {
        uncertainNotice = uncertainKind === "add"
          ? "Couldn't confirm your checklist item. Review it in Unshared checklist draft."
          : "Couldn't confirm your checklist edit. Review it in Unshared checklist draft.";
      }
    }
    const laterTouchedItems = new Set<string>();
    for (const { action } of later) {
      if (action.kind === "text" || action.kind === "remove") laterTouchedItems.add(action.id);
    }
    for (const [id, acked] of prevAcked) {
      const status = this.classifyAckedText(id, acked);
      if (status === "same") {
        this.ackedItemText.set(id, acked);
      } else if (status === "concurrent" && !laterTouchedItems.has(id) && acked.text.trim().length > 0) {
        overwrittenItems.set(id, acked.text);
      }
    }
    const lostMoves: string[] = [];
    let conflicts = 0;
    let voteConflicts = 0;
    let singleVoteConflict: { action: VoteAction; why: BoardRefusal } | null = null;
    let itemConflicts = 0;
    let itemOverwrites = 0;
    let splitUnsupported = false;
    const seenSplitGroups = new Set<string>(failedSplitGroups);
    for (const action of replayActions) {
      if (action.kind === "notes" && action.splitGroup !== undefined) {
        if (seenSplitGroups.has(action.splitGroup)) continue;
        seenSplitGroups.add(action.splitGroup);
        const whole: Extract<Action, { kind: "notes" }> = action.groupAction
          ? { kind: "notes", ...action.groupAction }
          : action;
        const why = this.replay(whole);
        if (why === null) continue;
        if (why === "split_unsupported") splitUnsupported = true;
        draft = whole;
        conflicts++;
        continue;
      }
      const why = this.replay(action);
      if (why === null) continue;
      if (action.kind === "notes") {
        if (why === "split_unsupported") splitUnsupported = true;
        draft = action;
      }
      if (action.kind === "text" && why === "item_gone") {
        if (action.text.trim().length > 0) lostItems.set(action.id, action.text);
        itemConflicts++;
      } else if (action.kind === "text" && why === "item_conflict") {
        if (action.text.trim().length > 0) overwrittenItems.set(action.id, action.text);
        itemOverwrites++;
      } else if (action.kind === "move" && why === "move_lost") {
        lostMoves.push(this.itemLabel(action.id, action.text));
      } else if (isVoteAction(action)) {
        if (action.kind === "vote") lostVotes.push(action);
        voteConflicts++;
        singleVoteConflict = voteConflicts === 1 && why !== "notes_conflict" && why !== "item_conflict" ? { action, why } : null;
      }
      conflicts++;
    }
    // If the user themselves removed an item later in the same queue, don't keep a draft for it.
    for (const { action } of later) {
      if (action.kind === "remove") {
        lostItems.delete(action.id);
        overwrittenItems.delete(action.id);
      }
    }
    if (draft) this.keepDraft(draft);
    for (const text of lostItems.values()) this.itemDrafts = [...this.itemDrafts, { id: ++this.draftId, text }];
    for (const [id, text] of overwrittenItems) {
      if (!lostItems.has(id)) this.itemDrafts = [...this.itemDrafts, { id: ++this.draftId, text }];
    }
    for (const vote of lostVotes) this.keepVoteDraft(vote);
    this.trackPending();
    this.refresh();
    this.notesChanged(before.notes, this.snapshot.notes);
    const changed = before.notes !== this.snapshot.notes || JSON.stringify(before.items) !== JSON.stringify(this.snapshot.items)
      || JSON.stringify(before.votes) !== JSON.stringify(this.snapshot.votes);
    this.options.changed(!baseline && !refused && changed);
    const redundantRemove = refused
      && ((refused.kind === "remove" && !this.hasItem(refused.id)) || (refused.kind === "unvote" && !this.hasVote(refused.vote)));
    if (refused && settled && settled.code !== "ok" && !redundantRemove) {
      const edit = refused.kind === "notes" ? "your notes edit" : isVoteAction(refused) ? VOTE_EDITS[refused.kind] : "your checklist edit";
      const extra = [...refusedItemIds].some((id) => lostItems.has(id)) ? " Your text is saved in Unshared checklist draft." : "";
      const more = conflicts ? " Some later edits conflicted with the shared board." : "";
      this.options.notice(`Couldn't share ${edit}. ${settled.message}${extra}${more}`);
    } else if (uncertainNotice) {
      this.options.notice(uncertainNotice);
    } else if (lostMoves.length > 0 && conflicts === lostMoves.length) {
      this.options.notice(moveLostNotice(lostMoves[0]!));
    } else if (itemConflicts > 0 && conflicts === itemConflicts) {
      this.options.notice(lostItems.size > 0
        ? "That checklist item was removed while you were editing it. Your text is saved in Unshared checklist draft."
        : "That checklist item was removed.");
    } else if ((itemOverwrites > 0 && conflicts === itemOverwrites) || (conflicts === 0 && overwrittenItems.size > 0)) {
      this.options.notice("A friend edited that item at the same time. Your text is saved in Unshared checklist draft.");
    } else if (conflicts && conflicts === voteConflicts) {
      this.options.notice(singleVoteConflict
        ? singleVoteConflict.why === "ballot_changed"
          ? REFUSALS.ballot_changed
          : `Couldn't share ${VOTE_EDITS[singleVoteConflict.action.kind]}. ${REFUSALS[singleVoteConflict.why]}`
        : "Some of your vote changes didn't count: those votes closed or were removed while you were away.");
    } else if (splitUnsupported && conflicts === 1) {
      this.options.notice(REFUSALS.split_unsupported);
    } else if (conflicts) {
      const extra = lostMoves.length > 0 ? ` ${moveLostNotice(lostMoves[0]!)}` : "";
      this.options.notice(`Some board changes conflicted with the shared board.${extra}`);
    } else if (settledOk.length > 0) {
      this.checkSettledTargets(settledOk, true);
      return;
    }
    if (settledOk.length > 0) this.checkSettledTargets(settledOk, false);
  }

  private settledFor(batch: { count: number; message: BoardUpdate } | null, settled: BoardSnapshot["settled"]): BoardSnapshot["settled"] {
    return batch && settled && settled.seq === batch.message.seq && settled.generation === batch.message.generation
      ? settled
      : null;
  }

  /** True when the server's state proves this in-flight batch could not have committed. */
  private batchProvablyUnapplied(
    batch: { count: number; message: BoardUpdate } | null,
    snapshot: BoardSnapshot,
    liveSnapshot: boolean,
  ): boolean {
    if (!batch) return false;
    const { split, seq, generation } = batch.message;
    if (split !== undefined && split.index < split.count - 1) return true;
    const receipt = snapshot.settled;
    if (receipt !== null && receipt.seq < seq) return true;
    return liveSnapshot && snapshot.generation > generation;
  }

  private uncertainBallot(
    batch: { count: number; message: BoardUpdate } | null,
    batchActions: readonly Action[],
    snapshot: BoardSnapshot,
    liveSnapshot: boolean,
  ): boolean {
    if (!batch || this.settledFor(batch, snapshot.settled)) return false;
    if (!batchActions.some((a) => a.kind === "ballot" && a.option !== null)) return false;
    if (!this.batchProvablyUnapplied(batch, snapshot, liveSnapshot)) return true;
    // No known baseline (the server evicted this voter's revision) is as unsafe as a changed one.
    return snapshot.ballotRev === undefined
      ? !liveSnapshot
      : this.ballotRev === null || snapshot.ballotRev !== this.ballotRev;
  }

  private itemTextState(id: string, doc = this.doc): { text: string; tv: string | null; tvBase: string[] } | null {
    for (const map of doc.getArray<unknown>("items")) {
      if (map instanceof Y.Map && map.get("id") === id) {
        const text = map.get("text");
        if (typeof text !== "string") return null;
        const rawTv = map.get("tv");
        const rawBase = map.get("tvBase");
        const tv = typeof rawTv === "string" ? rawTv : null;
        const tvBase = Array.isArray(rawBase) ? rawBase.filter((v): v is string => typeof v === "string") : [];
        return { text, tv, tvBase };
      }
    }
    return null;
  }

  private itemText(id: string, doc = this.doc): string | null {
    return this.itemTextState(id, doc)?.text ?? null;
  }

  /** Classify a previously authored rename against the current row's text version ancestry. */
  private classifyAckedText(id: string, acked: { tv: string; text: string }): "same" | "sequential" | "concurrent" | "gone" {
    const current = this.itemTextState(id);
    if (current === null) return "gone";
    if (current.tv === acked.tv) return current.text === acked.text ? "same" : "concurrent";
    if ((current.tv !== null && current.tvBase.includes(acked.tv)) || current.text === acked.text) return "sequential";
    return "concurrent";
  }

  private hasItem(id: string, doc = this.doc): boolean {
    for (const map of doc.getArray<unknown>("items")) if (map instanceof Y.Map && map.get("id") === id) return true;
    return false;
  }

  private hasVote(id: string, doc = this.doc): boolean {
    return this.findVoteIn(doc, id) !== undefined;
  }

  private findVoteIn(doc: Y.Doc, id: string): Y.Map<unknown> | undefined {
    for (const map of doc.getArray<unknown>("votes")) {
      if (map instanceof Y.Map && map.get("id") === id) return map;
    }
    return undefined;
  }

  private ownBallot(voteId: string, doc = this.doc): { option: string; ver: string } | null {
    const me = this.voter();
    if (me === null) return null;
    const map = this.findVoteIn(doc, voteId);
    const current = map?.get(BALLOT_PREFIX + me) as Partial<Ballot> | undefined;
    return typeof current?.option === "string" && typeof current.ver === "string"
      ? { option: current.option, ver: current.ver }
      : null;
  }

  private voteOptionText(vote: Y.Map<unknown>, optionId: string): string | null {
    const options = vote.get("options");
    if (!Array.isArray(options)) return null;
    const found = options.find((o: Partial<VoteOptionSpec>) => o?.id === optionId) as Partial<VoteOptionSpec> | undefined;
    return typeof found?.text === "string" ? oneLine(found.text).slice(0, MAX_VOTE_OPTION) : null;
  }

  private itemLabel(id: string, fallback: string): string {
    for (const map of this.doc.getArray<unknown>("items")) {
      if (map instanceof Y.Map && map.get("id") === id) {
        const text = map.get("text");
        if (typeof text === "string" && text.trim().length > 0) return text;
      }
    }
    return fallback;
  }

  /**
   * On a same-generation reconnect with queued edits, check whether any queued target or move
   * anchor disappeared on the server so we rebase cleanly instead of mutating tombstones.
   */
  private needsTargetRebase(snapshot: BoardSnapshot): boolean {
    const bytes = fromBase64(snapshot.board);
    if (!bytes) return false;
    const probe = new Y.Doc();
    try {
      Y.applyUpdate(probe, bytes);
      const liveItems = new Set<string>();
      for (const map of probe.getArray<unknown>("items")) {
        if (map instanceof Y.Map && typeof map.get("id") === "string") liveItems.add(map.get("id") as string);
      }
      const liveVotes = new Map<string, { closed: boolean; ballotVer: string; identity: string }>();
      const me = this.voter();
      const ballotKey = me === null ? null : BALLOT_PREFIX + me;
      for (const map of probe.getArray<unknown>("votes")) {
        if (map instanceof Y.Map && typeof map.get("id") === "string") {
          const raw = ballotKey ? map.get(ballotKey) as Partial<Ballot> | undefined : undefined;
          liveVotes.set(map.get("id") as string, {
            closed: map.get("closed") === true,
            ballotVer: typeof raw?.ver === "string" ? raw.ver : "",
            identity: voteIdentity(map),
          });
        }
      }
      const skip = this.settledFor(this.batch, snapshot.settled)?.code === "ok"
        ? this.batch!.count
        : 0;
      const { actions, cancelled } = cancelUnsentBallots(this.queue.slice(skip).map((q) => q.action));
      if (cancelled) return true;
      for (const action of actions) {
        if (action.kind === "add") {
          liveItems.add(action.item.id);
        } else if (action.kind === "vote") {
          liveVotes.set(action.id, { closed: false, ballotVer: "", identity: JSON.stringify([action.id, me, action.question, action.options]) });
        } else if (action.kind === "text" || action.kind === "tick") {
          if (!liveItems.has(action.id)) return true;
        } else if (action.kind === "move") {
          if (!liveItems.has(action.id)) return true;
          const hasBefore = action.before !== undefined && liveItems.has(action.before);
          const hasAfter = action.after !== undefined && liveItems.has(action.after);
          if (!hasBefore && !hasAfter) return true;
        } else if (action.kind === "ballot" || action.kind === "close") {
          const info = liveVotes.get(action.vote);
          if (info === undefined || (action.identity !== undefined && info.identity !== action.identity)
            || (action.kind === "ballot" && info.closed)) return true;
          if (action.kind === "ballot") {
            if (action.option === null) {
              if (action.expectedVer !== undefined && info.ballotVer !== "" && info.ballotVer !== action.expectedVer) return true;
              info.ballotVer = "";
            } else {
              info.ballotVer = action.ver ?? info.ballotVer;
            }
          }
        } else if (action.kind === "unvote") {
          const info = liveVotes.get(action.vote);
          if (info && action.identity !== undefined && info.identity !== action.identity) return true;
          liveVotes.delete(action.vote);
        }
      }
      return false;
    } catch {
      return false;
    } finally {
      probe.destroy();
    }
  }

  /** Keep authored checklist text as a draft when a concurrent remote update overwrites it after ACK. */
  private checkAckedItemOverwrites(): void {
    if (this.ackedItemText.size === 0) return;
    const queuedItems = new Set<string>();
    for (const { action } of this.queue) {
      if (action.kind === "text" || action.kind === "remove") queuedItems.add(action.id);
    }
    const overwritten: string[] = [];
    for (const [id, acked] of [...this.ackedItemText]) {
      const status = this.classifyAckedText(id, acked);
      if (status === "same") continue;
      this.ackedItemText.delete(id);
      if (status === "concurrent" && !queuedItems.has(id) && acked.text.trim().length > 0) {
        overwritten.push(acked.text);
      }
    }
    if (overwritten.length > 0) {
      for (const text of overwritten) this.itemDrafts = [...this.itemDrafts, { id: ++this.draftId, text }];
      this.options.notice("A friend edited that item at the same time. Your text is saved in Unshared checklist draft.");
    }
  }

  /** Report edits whose target vanished or changed concurrently right before an `ok` reply arrived. */
  private checkSettledTargets(actions: Action[], notify = true): void {
    const selfRemovedItems = new Set<string>();
    const queuedTexts = new Set<string>();
    for (const a of actions) if (a.kind === "remove") selfRemovedItems.add(a.id);
    for (const { action } of this.queue) {
      if (action.kind === "remove") selfRemovedItems.add(action.id);
      else if (action.kind === "text") queuedTexts.add(action.id);
    }
    const queuedBallots = new Set<string>();
    for (const { action } of this.queue) if (action.kind === "ballot" && action.option !== null) queuedBallots.add(action.vote);
    const settledTexts = new Map<string, { tv: string; text: string }>();
    const lostItems = new Map<string, string>();
    const overwrittenItems = new Map<string, string>();
    const lostMoves: string[] = [];
    let lostBallot = false;
    let ballotChanged = false;
    for (let i = 0; i < actions.length; i++) {
      const action = actions[i]!;
      if (action.kind === "text" && !selfRemovedItems.has(action.id)) {
        settledTexts.set(action.id, { tv: action.tv, text: action.text });
      } else if (action.kind === "remove") {
        settledTexts.delete(action.id);
      } else if (action.kind === "move" && this.hasItem(action.id)) {
        const hasBefore = action.before !== undefined && this.hasItem(action.before);
        const hasAfter = action.after !== undefined && this.hasItem(action.after);
        const selfRemovedAnchor = (action.before !== undefined && selfRemovedItems.has(action.before))
          || (action.after !== undefined && selfRemovedItems.has(action.after));
        if (!hasBefore && !hasAfter && !selfRemovedAnchor) lostMoves.push(this.itemLabel(action.id, action.text));
      } else if (action.kind === "ballot") {
        if (!this.hasVote(action.vote)) {
          lostBallot = true;
        } else if (action.option === null && !queuedBallots.has(action.vote)
          && !actions.slice(i + 1).some((a) => a.kind === "ballot" && a.vote === action.vote && a.option !== null)
          && this.hasOwnBallot(action.vote)) {
          ballotChanged = true;
        }
      }
    }
    for (const [id, settled] of settledTexts) {
      if (queuedTexts.has(id)) continue;
      const status = this.classifyAckedText(id, settled);
      if (status === "gone") {
        this.ackedItemText.delete(id);
        if (settled.text.trim().length > 0) lostItems.set(id, settled.text);
      } else if (status === "same") {
        if (settled.text.trim().length > 0) this.ackedItemText.set(id, settled);
      } else if (status === "sequential") {
        this.ackedItemText.delete(id);
      } else {
        this.ackedItemText.delete(id);
        if (settled.text.trim().length > 0) overwrittenItems.set(id, settled.text);
      }
    }
    if (lostItems.size > 0) {
      for (const text of lostItems.values()) this.itemDrafts = [...this.itemDrafts, { id: ++this.draftId, text }];
      if (notify) this.options.notice("That checklist item was removed while you were editing it. Your text is saved in Unshared checklist draft.");
    } else if (overwrittenItems.size > 0) {
      for (const text of overwrittenItems.values()) this.itemDrafts = [...this.itemDrafts, { id: ++this.draftId, text }];
      if (notify) this.options.notice("A friend edited that item at the same time. Your text is saved in Unshared checklist draft.");
    } else if (notify && lostMoves.length > 0) {
      this.options.notice(moveLostNotice(lostMoves[0]!));
    } else if (notify && ballotChanged) {
      this.options.notice(REFUSALS.ballot_changed);
    } else if (notify && lostBallot) {
      this.options.notice("Couldn't share your vote. That vote was removed.");
    }
  }

  private hasOwnBallot(voteId: string, doc = this.doc): boolean {
    const me = this.voter();
    if (me === null) return false;
    for (const map of doc.getArray<unknown>("votes")) {
      if (map instanceof Y.Map && map.get("id") === voteId) return map.has(BALLOT_PREFIX + me);
    }
    return false;
  }

  private keepDraft(action: Action): void {
    if (action.kind === "notes") {
      const { start, removed, inserted } = action.splice;
      const text = action.attempted ?? (action.base.slice(0, start) + inserted + action.base.slice(start + removed));
      this.drafts = [...this.drafts, { id: ++this.draftId, text }];
    }
  }

  private keepVoteDraft(action: Extract<Action, { kind: "vote" }>): void {
    this.voteDrafts = [...this.voteDrafts, {
      id: ++this.draftId,
      question: action.question,
      options: action.options.map((o) => o.text),
    }];
  }

  close(): void {
    this.offline();
    if (this.savingTimer) clearTimeout(this.savingTimer);
    this.notesListeners.clear();
    this.doc.destroy();
    this.staging.destroy();
  }

  /** Called before re-rendering so the notes textarea can keep its caret. */
  onRemoteNotes(fn: (change: NotesChange) => void): () => void {
    this.notesListeners.add(fn);
    return () => this.notesListeners.delete(fn);
  }

  private notesChanged(before: string, after: string, delta?: NotesDelta): void {
    if (before === after) return;
    if (!delta) {
      const { start, removed, inserted } = textSplice(before, after);
      delta = [{ retain: start }, { delete: removed }, { insert: inserted }];
    }
    const change = { before, after, delta };
    for (const fn of this.notesListeners) fn(change);
  }

  private trackPending(): void {
    if (this.queue.length === 0) {
      if (this.savingTimer) clearTimeout(this.savingTimer);
      this.savingTimer = null;
      this.saving = false;
    } else if (!this.saving && !this.savingTimer) {
      this.savingTimer = setTimeout(() => {
        this.savingTimer = null;
        this.saving = true;
        this.options.changed(false);
      }, BOARD_SAVING_MS);
    }
  }

  private schedule(delay: number): void {
    if (!this.online || this.queue.length === 0) return;
    this.timer ??= setTimeout(() => {
      this.timer = null;
      this.flush();
    }, delay);
  }

  private flush(): void {
    const first = this.queue[0];
    if (!this.online || !first) return;
    if (!this.batch) {
      const parts: Uint8Array[] = [];
      const kind = batchKind(first.action);
      let size = 0;
      let structs = 0;
      let deleteRanges = 0;
      for (const entry of this.queue) {
        if (batchKind(entry.action) !== kind) break;
        if (parts.length > 0 && (
          size + entry.bytes.byteLength > MAX_BOARD_UPDATE_BYTES
          || structs + entry.structs > MAX_BOARD_UPDATE_STRUCTS
          || deleteRanges + entry.deleteRanges > MAX_BOARD_UPDATE_DELETE_RANGES
        )) break;
        size += entry.bytes.byteLength;
        structs += entry.structs;
        deleteRanges += entry.deleteRanges;
        parts.push(entry.bytes);
        if (kind === "vote" || kind === "split") break;
      }
      let count = parts.length;
      let bytes = count > 1 ? Y.mergeUpdates(parts) : first.bytes;
      if (count > 1) {
        const merged = updateComplexity(bytes);
        if (bytes.byteLength > MAX_BOARD_UPDATE_BYTES
          || merged.structs > MAX_BOARD_UPDATE_STRUCTS
          || merged.deleteRanges > MAX_BOARD_UPDATE_DELETE_RANGES) {
          bytes = first.bytes;
          count = 1;
        }
      }
      const split = first.action.kind === "notes"
        && first.action.splitGroup !== undefined
        && first.action.splitIndex !== undefined
        && first.action.splitCount !== undefined
        && first.action.splitCount > 1
        ? { id: first.action.splitGroup, index: first.action.splitIndex, count: first.action.splitCount }
        : undefined;
      this.batch = {
        count,
        message: { t: "board", seq: ++this.seq, generation: this.generation, update: toBase64(bytes), ...(split ? { split } : {}) },
      };
    }
    this.schedule(BOARD_ACK_MS);
    this.options.send(this.batch.message);
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // ---------------------------------------------------------------------------
  // Reading

  /** Items in list order, paired with the maps that hold them. Anything malformed is skipped. */
  private ordered(doc = this.doc): { item: BoardItem; key: string; map: Y.Map<unknown> }[] {
    const out: { item: BoardItem; key: string; map: Y.Map<unknown> }[] = [];
    for (const map of doc.getArray("items")) {
      if (!(map instanceof Y.Map)) continue;
      const item = readItem(map);
      if (item) out.push({ item, key: orderKey(map.get("pos"), item.id), map });
    }
    return out.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  }

  private refresh(): void {
    const me = this.voter();
    const votes: BoardVote[] = [];
    for (const map of this.doc.getArray("votes")) {
      const vote = map instanceof Y.Map ? readVote(map, me) : null;
      if (vote) votes.unshift(vote);
    }
    this.snapshot = { items: this.ordered().map((o) => o.item), notes: this.doc.getText("notes").toString(), votes };
    if (this.uncertainVoteIds.length > 0) {
      const byId = new Map(votes.map((v) => [v.id, v]));
      this.uncertainVoteIds = this.uncertainVoteIds.filter((id) => {
        const vote = byId.get(id);
        const keep = vote !== undefined && !vote.closed && vote.choice !== this.uncertainIntended.get(id);
        if (!keep) this.uncertainIntended.delete(id);
        return keep;
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Editing. Each returns why it was refused, or null.

  addItem(raw: string): BoardRefusal | null {
    const text = oneLine(raw).trim();
    if (text.length === 0) return "empty";
    if (text.length > MAX_ITEM_TEXT) return "item_too_long";
    const item = { id: randomId(9), text, done: false, doneBy: null, by: this.who() };
    return this.edit({ kind: "add", item, tv: randomId(9) });
  }

  setItemText(id: string, raw: string): BoardRefusal | null {
    const text = oneLine(raw);
    if (text.length > MAX_ITEM_TEXT) return "item_too_long";
    const state = this.itemTextState(id, this.staging);
    if (state !== null && state.text === text) return null;
    this.ackedItemText.delete(id);
    return this.edit({
      kind: "text", id, text, tv: randomId(9),
      ...(state ? { base: state.text, baseTv: state.tv } : {}),
    });
  }

  setDone(id: string, done: boolean): BoardRefusal | null {
    return this.edit({ kind: "tick", id, done, doneBy: done ? this.who() : null });
  }

  remove(id: string): BoardRefusal | null {
    this.ackedItemText.delete(id);
    this.ownItemTv.delete(id);
    return this.edit({ kind: "remove", id });
  }

  move(id: string, by: -1 | 1): BoardRefusal | null {
    const list = this.snapshot.items;
    const from = list.findIndex((item) => item.id === id);
    const to = from + by;
    if (from < 0 || to < 0 || to >= list.length) return null;
    const before = list[to < from ? to - 1 : to]?.id;
    const after = list[to < from ? to : to + 1]?.id;
    return this.edit({ kind: "move", id, text: list[from]!.text, before, after });
  }

  /** Start a vote. Options are trimmed; blank ones are left out. */
  startVote(rawQuestion: string, rawOptions: readonly string[]): BoardRefusal | null {
    const question = oneLine(rawQuestion).trim();
    const texts = rawOptions.map((o) => oneLine(o).trim()).filter((o) => o.length > 0);
    if (question.length === 0) return "no_question";
    if (question.length > MAX_VOTE_QUESTION || texts.some((t) => t.length > MAX_VOTE_OPTION)) return "vote_too_long";
    const distinct = new Set(texts.map((t) => t.toLocaleLowerCase()));
    if (texts.length < MIN_VOTE_OPTIONS || texts.length > MAX_VOTE_OPTIONS || distinct.size !== texts.length) return "vote_options";
    const options = texts.map((text, i) => ({ id: String.fromCharCode(97 + i), text }));
    return this.edit({ kind: "vote", id: randomId(9), question, options });
  }

  /** Pick an option, or null to take your vote back. */
  castVote(vote: string, option: string | null): BoardRefusal | null {
    const map = this.findVoteMap(vote);
    const identity = map ? voteIdentity(map) : undefined;
    const me = this.voter();
    const current = map && me !== null ? map.get(BALLOT_PREFIX + me) as Partial<Ballot> | undefined : undefined;
    const prevVer = typeof current?.ver === "string" ? current.ver : null;
    const action: Action = option === null
      ? { kind: "ballot", vote, option: null, identity, ...(prevVer !== null ? { expectedVer: prevVer } : {}) }
      : { kind: "ballot", vote, option, ver: randomId(9), replacedVer: prevVer, identity };
    const refusal = this.edit(action);
    if (refusal === null && this.uncertainVoteIds.includes(vote)) {
      this.uncertainIntended.delete(vote);
      this.uncertainVoteIds = this.uncertainVoteIds.filter((id) => id !== vote);
      this.options.changed(false);
    }
    return refusal;
  }

  closeVote(vote: string): BoardRefusal | null {
    return this.edit({ kind: "close", vote, identity: this.voteIdentityOf(vote) });
  }

  removeVote(vote: string): BoardRefusal | null {
    return this.edit({ kind: "unvote", vote, identity: this.voteIdentityOf(vote) });
  }

  private findVoteMap(id: string): Y.Map<unknown> | undefined {
    for (const map of this.staging.getArray<unknown>("votes")) {
      if (map instanceof Y.Map && map.get("id") === id) return map;
    }
    return undefined;
  }

  private voteIdentityOf(id: string): string | undefined {
    const map = this.findVoteMap(id);
    return map ? voteIdentity(map) : undefined;
  }

  /** Takes the textarea's whole new value and applies just what changed. */
  editNotes(next: string): BoardRefusal | null {
    const base = this.snapshot.notes;
    if (next === base) return null;
    if (next.length > MAX_NOTES && next.length > base.length) return "notes_too_long";
    return this.edit({ kind: "notes", base, splice: textSplice(base, next) });
  }

  private edit(action: Action): BoardRefusal | null {
    const queued = this.queue.length;
    const refusal = this.record(action);
    if (refusal) {
      if (this.queue.length !== queued) this.refresh();
      if (action.kind === "notes") {
        this.keepDraft(action);
        this.options.changed(false);
      }
      return refusal;
    }
    this.refresh();
    this.trackPending();
    this.schedule(BOARD_FLUSH_MS);
    this.options.changed(false);
    return null;
  }

  private replay(action: Action): BoardRefusal | "notes_conflict" | "item_conflict" | null {
    if (action.kind === "text") {
      const current = this.itemTextState(action.id, this.staging);
      if (current === null) return "item_gone";
      const diverged = action.baseTv != null
        ? current.tv !== action.baseTv
        : action.base !== undefined && (current.tv !== null || current.text !== action.base);
      if (diverged && current.text !== action.text) return "item_conflict";
      return this.record(action);
    }
    if (action.kind !== "notes") return this.record(action);
    const base = this.staging.getText("notes").toString();
    const splice = rebaseSplice(action.base, base, action.splice);
    if (splice === null) return "notes_conflict";
    return this.record({
      kind: "notes", base, splice,
      ...(action.attempted !== undefined ? { attempted: action.attempted } : {}),
    });
  }

  private record(action: Action): BoardRefusal | null {
    const staged = this.staging;
    let bytes: Uint8Array | undefined;
    const capture = (update: Uint8Array) => { bytes = update; };
    staged.on("update", capture);
    const refusal = staged.transact(() => this.applyAction(action));
    staged.off("update", capture);
    if (!bytes) return refusal;
    const { structs, deleteRanges } = updateComplexity(bytes);
    if (bytes.byteLength > MAX_BOARD_UPDATE_BYTES
      || structs > MAX_BOARD_UPDATE_STRUCTS
      || deleteRanges > MAX_BOARD_UPDATE_DELETE_RANGES
      || this.queuedBytes + bytes.byteLength > MAX_BOARD_PENDING_BYTES) {
      staged.destroy();
      this.staging = new Y.Doc();
      Y.applyUpdate(this.staging, Y.encodeStateAsUpdate(this.doc));
      if (action.kind === "notes" && action.splice.removed > 1 && deleteRanges > MAX_BOARD_UPDATE_DELETE_RANGES) {
        return this.recordSplitNotes(action);
      }
      return "sync_pending";
    }
    this.queue.push({ action, bytes, structs, deleteRanges });
    this.queuedBytes += bytes.byteLength;
    Y.applyUpdate(this.doc, bytes);
    if (action.kind === "text") this.ownItemTv.set(action.id, action.tv);
    else if (action.kind === "remove") this.ownItemTv.delete(action.id);
    return null;
  }

  private recordSplitNotes(action: Extract<Action, { kind: "notes" }>): BoardRefusal | null {
    const notesLen = this.doc.getText("notes").length;
    const finalLen = notesLen - action.splice.removed + action.splice.inserted.length;
    if (finalLen > MAX_NOTES && finalLen > notesLen) return "notes_too_long";
    if (!this.splitStaging) return "split_unsupported";
    const attempted = action.attempted
      ?? (action.base.slice(0, action.splice.start) + action.splice.inserted + action.base.slice(action.splice.start + action.splice.removed));
    const splitGroup = randomId(9);
    const groupAction = { base: action.base, splice: action.splice, attempted };
    const makeScratch = (encoded: Uint8Array): Y.Doc => {
      const d = new Y.Doc();
      Y.applyUpdate(d, encoded);
      return d;
    };
    const pieces: QueuedUpdate[] = [];
    let addedBytes = 0;
    let addedStructs = 0;
    const state = { doc: makeScratch(Y.encodeStateAsUpdate(this.doc)) };
    let committed = false;
    const splitIntoTwo = (piece: Extract<Action, { kind: "notes" }>): BoardRefusal | null => {
      const { start, removed, inserted } = piece.splice;
      const firstHalf = Math.floor(removed / 2);
      const secondHalf = removed - firstHalf;
      const afterSecond = piece.base.slice(0, start + firstHalf) + piece.base.slice(start + removed);
      const err1 = collect({
        kind: "notes", base: piece.base,
        splice: { start: start + firstHalf, removed: secondHalf, inserted: "" },
        attempted, splitGroup, groupAction,
      });
      if (err1) return err1;
      return collect({
        kind: "notes", base: afterSecond,
        splice: { start, removed: firstHalf, inserted },
        attempted, splitGroup, groupAction,
      });
    };
    const collect = (piece: Extract<Action, { kind: "notes" }>): BoardRefusal | null => {
      const snap = Y.encodeStateAsUpdate(state.doc);
      let bytes: Uint8Array | undefined;
      const capture = (u: Uint8Array) => { bytes = u; };
      state.doc.on("update", capture);
      const refusal = state.doc.transact(() => applyNotesOn(state.doc, piece));
      state.doc.off("update", capture);
      if (!bytes) return refusal;
      const { structs, deleteRanges } = updateComplexity(bytes);
      if (bytes.byteLength <= MAX_BOARD_UPDATE_BYTES
        && structs <= MAX_BOARD_UPDATE_STRUCTS
        && deleteRanges <= MAX_BOARD_UPDATE_DELETE_RANGES) {
        if (pieces.length >= MAX_BOARD_SPLIT_PIECES
          || addedBytes + bytes.byteLength > MAX_BOARD_UPDATE_BYTES
          || addedStructs + structs > MAX_BOARD_UPDATE_STRUCTS
          || this.queuedBytes + addedBytes + bytes.byteLength > MAX_BOARD_PENDING_BYTES) return "sync_pending";
        pieces.push({ action: piece, bytes, structs, deleteRanges });
        addedBytes += bytes.byteLength;
        addedStructs += structs;
        return null;
      }
      if (piece.splice.removed > 1 && deleteRanges > MAX_BOARD_UPDATE_DELETE_RANGES) {
        state.doc.destroy();
        state.doc = makeScratch(snap);
        return splitIntoTwo(piece);
      }
      return "sync_pending";
    };
    try {
      const err = splitIntoTwo(action);
      if (err) return err;
      const splitCount = pieces.length;
      for (let i = 0; i < splitCount; i++) {
        const entry = pieces[i]!;
        entry.action = { ...(entry.action as Extract<Action, { kind: "notes" }>), splitIndex: i, splitCount };
        this.queue.push(entry);
        this.queuedBytes += entry.bytes.byteLength;
        Y.applyUpdate(this.doc, entry.bytes);
      }
      this.staging.destroy();
      this.staging = state.doc;
      committed = true;
      return null;
    } finally {
      if (!committed) state.doc.destroy();
    }
  }

  private applyAction(action: Action): BoardRefusal | null {
    if (isVoteAction(action)) return this.applyVote(action);
    if (action.kind === "notes") return applyNotesOn(this.staging, action);

    const items = this.staging.getArray<Y.Map<unknown>>("items");
    const list = this.ordered(this.staging);
    if (action.kind === "add") {
      if (list.some(({ item }) => item.id === action.item.id)) return null;
      if (list.length >= MAX_BOARD_ITEMS) return "too_many_items";
      const pos = between(list.at(-1)?.key, undefined);
      if (pos.length > MAX_BOARD_POSITION) return "order_too_long";
      const map = new Y.Map<unknown>();
      const tv = action.tv ?? randomId(9);
      for (const [key, value] of Object.entries({ ...action.item, pos, tv, tvBase: [] })) map.set(key, value);
      items.push([map]);
      return null;
    }

    const row = list.find(({ item }) => item.id === action.id);
    if (!row) return action.kind === "remove" ? null : "item_gone";
    switch (action.kind) {
      case "text":
        if (row.item.text !== action.text) {
          const prevTv = row.map.get("tv");
          const rawBase = row.map.get("tvBase");
          const prevBase = Array.isArray(rawBase) ? rawBase.filter((v): v is string => typeof v === "string") : [];
          const nextBase = typeof prevTv === "string"
            ? prevTv !== this.ownItemTv.get(action.id)
              ? [prevTv, ...prevBase.filter((v) => v !== prevTv)].slice(0, MAX_TEXT_ANCESTRY)
              : prevBase.slice(0, MAX_TEXT_ANCESTRY)
            : [];
          row.map.set("text", action.text);
          row.map.set("tv", action.tv);
          row.map.set("tvBase", nextBase);
        }
        break;
      case "tick":
        if (row.item.done !== action.done || row.item.doneBy !== action.doneBy) {
          row.map.set("done", action.done);
          row.map.set("doneBy", action.doneBy);
        }
        break;
      case "remove":
        items.delete(items.toArray().indexOf(row.map), 1);
        break;
      case "move": {
        const neighbours = list.filter((other) => other !== row);
        const before = neighbours.findIndex(({ item }) => item.id === action.before);
        const after = neighbours.findIndex(({ item }) => item.id === action.after);
        if (before === -1 && after === -1) return "move_lost";
        const gap = before === -1 ? after : before + 1;
        const pos = between(neighbours[gap - 1]?.key, neighbours[gap]?.key);
        if (pos.length > MAX_BOARD_POSITION) return "order_too_long";
        row.map.set("pos", pos);
        break;
      }
    }
    return null;
  }

  /** Votes are checked on the server against who sent them, so they carry the name it knows us by. */
  private applyVote(action: VoteAction): BoardRefusal | null {
    const me = this.voter();
    const name = cleanName(this.options.name()) ?? "";
    const votes = this.staging.getArray<unknown>("votes");
    const all = votes.toArray();
    const id = action.kind === "vote" ? action.id : action.vote;
    const index = all.findIndex((map) => map instanceof Y.Map && map.get("id") === id);
    const map = index === -1 ? undefined : all[index] as Y.Map<unknown>;
    const runs = () => this.options.host?.() === true || (me !== null && map?.get("creator") === me);

    if (action.kind === "vote") {
      if (map) return null;
      if (me === null) return "no_voter";
      if (all.length >= MAX_VOTES) return "too_many_votes";
      const vote = new Y.Map<unknown>();
      const fields = { id, question: action.question, options: action.options, creator: me, by: name, closed: false, closedBy: null };
      for (const [key, value] of Object.entries(fields)) vote.set(key, value);
      votes.push([vote]);
      return null;
    }
    if (action.kind === "unvote") {
      if (!map || (action.identity !== undefined && voteIdentity(map) !== action.identity)) return null;
      if (map.get("closed") !== true && !runs()) return "not_yours";
      votes.delete(index, 1);
      return null;
    }
    if (!map || (action.identity !== undefined && voteIdentity(map) !== action.identity)) return "vote_gone";
    if (action.kind === "close") {
      if (map.get("closed") === true) return null;
      if (!runs()) return "not_yours";
      map.set("closed", true);
      map.set("closedBy", name);
      return null;
    }
    if (map.get("closed") === true) return "vote_closed";
    if (me === null) return "no_voter";
    const key = BALLOT_PREFIX + me;
    const current = map.get(key) as Partial<Ballot> | undefined;
    if (action.option === null) {
      if (current === undefined) return null;
      if (action.expectedVer !== undefined && current.ver !== action.expectedVer) return "ballot_changed";
      map.delete(key);
      return null;
    }
    const options = map.get("options");
    if (!Array.isArray(options) || !options.some((o: Partial<VoteOptionSpec>) => o?.id === action.option)) return "vote_gone";
    if (current?.option !== action.option || current.name !== name) {
      map.set(key, { option: action.option, name, ver: action.ver ?? randomId(9) } satisfies Ballot);
    }
    return null;
  }

  private voter(): string | null {
    return this.options.voter?.() ?? null;
  }

  private who(): string {
    return this.options.name().slice(0, MAX_NAME_LENGTH);
  }
}

/**
 * Move a local splice past one remote delta. Returns null when the remote edit inserted strictly
 * inside a replaced selection or deleted across the edited range, so callers keep a draft instead
 * of erasing a peer's text.
 */
export function mapSplice(splice: TextSplice, delta: NotesDelta): TextSplice | null {
  const s = splice.start;
  const e = splice.start + splice.removed;
  let at = 0;
  let nextStart = s;
  for (const op of delta) {
    if (op.retain !== undefined) {
      at += op.retain;
    } else if (op.insert !== undefined) {
      const len = typeof op.insert === "string" ? op.insert.length : 1;
      if (at < s || (at === s && splice.removed > 0)) {
        nextStart += len;
      } else if (at > s && at < e) {
        return null;
      }
    } else if (op.delete !== undefined) {
      const dStart = at;
      const dEnd = at + op.delete;
      at = dEnd;
      if (dEnd <= s) {
        nextStart -= op.delete;
      } else if (dStart < e) {
        return null;
      }
    }
  }
  return { start: nextStart, removed: splice.removed, inserted: splice.inserted };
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
export function boardMarkdown(title: string, content: Omit<BoardContent, "votes"> & { votes?: BoardVote[] }): string {
  const lines = [`# ${markdownText(title)}`, ""];
  for (const item of content.items) {
    lines.push(`- [${item.done ? "x" : " "}] ${markdownText(item.text)}${item.done && item.doneBy ? ` (ticked by ${markdownText(item.doneBy)})` : ""}`);
  }
  if (content.items.length > 0) lines.push("");
  if (content.votes?.length) {
    lines.push("## Votes", "");
    for (const vote of content.votes) lines.push(...voteMarkdown(vote), "");
  }
  lines.push("## Notes", "");
  const header = lines.join("\n");
  if (!content.notes) return header;
  return `${header}\n${content.notes}${content.notes.endsWith("\n") ? "" : "\n"}`;
}

/** The leading options of a vote, or none while nobody has voted. */
export function leaders(vote: BoardVote): VoteOption[] {
  const most = Math.max(0, ...vote.options.map((o) => o.voters.length));
  return most === 0 ? [] : vote.options.filter((o) => o.voters.length === most);
}

function voteMarkdown(vote: BoardVote): string[] {
  const plural = (n: number) => `${n} vote${n === 1 ? "" : "s"}`;
  const status = vote.closed
    ? `Closed by ${markdownText(vote.closedBy ?? "someone")}. Started by ${markdownText(vote.by || "someone")}.`
    : `Open. Started by ${markdownText(vote.by || "someone")}.`;
  const lines = [`### ${markdownText(vote.question)}`, "", status, ""];
  for (const option of vote.options) {
    const who = option.voters.length > 0 ? ` (${option.voters.map(markdownText).join(", ")})` : "";
    lines.push(`- ${markdownText(option.text)}: ${plural(option.voters.length)}${who}`);
  }
  const top = leaders(vote);
  if (vote.closed) {
    lines.push("", top.length === 0 ? "Result: no votes." : `${top.length === 1 ? "Result" : "Tie"}: ${top.map((o) => markdownText(o.text)).join(", ")}.`);
  }
  return lines;
}

function markdownText(text: string): string {
  const plain = oneLine(text);
  // A code span prevents GFM extended autolinks in plain-text fields. Pad it so
  // a backtick at a field boundary stays part of the text.
  if (/https?:\/\/|www\.|[^\s@]+@[^\s@]+\./i.test(plain)) {
    const fence = "`".repeat(1 + Math.max(0, ...[...plain.matchAll(/`+/g)].map(([run]) => run.length)));
    return `${fence} ${plain} ${fence}`;
  }
  return plain.replace(/[\\`*_{}\[\]()<>#+!|~&]/g, "\\$&");
}

function applyNotesOn(doc: Y.Doc, action: Extract<Action, { kind: "notes" }>): BoardRefusal | null {
  const notes = doc.getText("notes");
  const { start, removed, inserted } = action.splice;
  const length = notes.length - removed + inserted.length;
  if (length > MAX_NOTES && length > notes.length) return "notes_too_long";
  if (removed) notes.delete(start, removed);
  if (inserted) notes.insert(start, inserted);
  return null;
}

function updateComplexity(bytes: Uint8Array): { structs: number; deleteRanges: number } {
  const decoded = Y.decodeUpdate(bytes);
  let deleteRanges = 0;
  for (const ranges of decoded.ds.clients.values()) deleteRanges += ranges.length;
  return { structs: decoded.structs.length, deleteRanges };
}

function moveLostNotice(text: string): string {
  const label = text.trim();
  return label ? `Couldn't move “${label}”.` : "Couldn't move that item.";
}

function voteIdentity(map: Y.Map<unknown>): string {
  return JSON.stringify([map.get("id"), map.get("creator"), map.get("question"), map.get("options")]);
}

function readVote(map: Y.Map<unknown>, me: string | null): BoardVote | null {
  const { id, question, options, by, creator, closed, closedBy } = Object.fromEntries(map.entries()) as Record<string, unknown>;
  if (typeof id !== "string" || typeof question !== "string" || !Array.isArray(options)) return null;
  const choices: VoteOption[] = [];
  for (const option of options as unknown[]) {
    const { id: optionId, text } = (option ?? {}) as Record<string, unknown>;
    if (typeof optionId === "string" && typeof text === "string") choices.push({ id: optionId, text: oneLine(text).slice(0, MAX_VOTE_OPTION), voters: [] });
  }
  let choice: string | null = null;
  let total = 0;
  for (const [key, value] of map.entries()) {
    if (!key.startsWith(BALLOT_PREFIX)) continue;
    const { option, name } = (value ?? {}) as Partial<Ballot>;
    const picked = choices.find((o) => o.id === option);
    if (!picked) continue;
    picked.voters.push(typeof name === "string" ? name.slice(0, MAX_NAME_LENGTH * 2) : "");
    total++;
    if (me !== null && key === BALLOT_PREFIX + me) choice = picked.id;
  }
  for (const option of choices) option.voters.sort((a, b) => a.localeCompare(b));
  return {
    id,
    question: oneLine(question).slice(0, MAX_VOTE_QUESTION),
    options: choices,
    by: typeof by === "string" ? by : "",
    mine: me !== null && creator === me,
    closed: closed === true,
    closedBy: closed === true && typeof closedBy === "string" ? closedBy : null,
    choice,
    total,
  };
}

function readItem(map: Y.Map<unknown>): BoardItem | null {
  const { id, text, done, doneBy, by } = map.toJSON() as Record<string, unknown>;
  if (typeof id !== "string" || typeof text !== "string") return null;
  const name = (v: unknown) => (typeof v === "string" && v !== "" ? v.slice(0, MAX_NAME_LENGTH) : null);
  return { id, text: oneLine(text).slice(0, MAX_ITEM_TEXT), done: done === true, doneBy: done === true ? name(doneBy) : null, by: name(by) ?? "" };
}

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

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

export function textSplice(current: string, next: string): TextSplice {
  let start = 0;
  while (start < current.length && start < next.length && current[start] === next[start]) start++;
  let end = 0;
  while (end < current.length - start && end < next.length - start && current[current.length - 1 - end] === next[next.length - 1 - end]) end++;
  // Keep the ranges on code point boundaries.
  if (start > 0 && isHighSurrogate(current.charCodeAt(start - 1))) start--;
  if (end > 0 && isLowSurrogate(current.charCodeAt(current.length - end))) end--;
  return { start, removed: current.length - start - end, inserted: next.slice(start, next.length - end) };
}

/**
 * Build the splice replaced by an IME composition from the selection recorded at compositionstart,
 * so inserting characters identical to neighbouring ones keeps the real caret position.
 */
export function compositionSplice(base: string, composed: string, start: number, end: number): TextSplice {
  const s = Math.max(0, Math.min(start, base.length));
  const e = Math.max(s, Math.min(end, base.length));
  const prefix = base.slice(0, s);
  const suffix = base.slice(e);
  if (composed.length >= prefix.length + suffix.length && composed.startsWith(prefix) && composed.endsWith(suffix)) {
    return { start: s, removed: e - s, inserted: composed.slice(prefix.length, composed.length - suffix.length) };
  }
  return textSplice(base, composed);
}

/** Move a splice past non-overlapping changes. Preserve ambiguous or overlapping edits as a draft. */
export function rebaseSplice(base: string, current: string, splice: TextSplice): TextSplice | null {
  if (base === current) return splice;
  const remote = textSplice(base, current);
  if (remote.start + remote.removed < splice.start) {
    return { ...splice, start: splice.start + remote.inserted.length - remote.removed };
  }
  if (splice.start + splice.removed < remote.start) return splice;
  return null;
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
