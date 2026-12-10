import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { MAX_ITEM_TEXT, MAX_NOTES } from "../../shared/board.ts";
import { REFUSALS, boardMarkdown, compositionSplice, mapIndex, mapSplice, rebaseSplice, type BoardItem, type BoardRefusal, type NotesChange, type TextSplice } from "../rtc/board.ts";
import type { Call, CallView } from "../rtc/call.ts";
import { BoardVotes } from "./BoardVotes.tsx";
import { useSidePanelFit } from "./hooks.ts";
import { ArrowDownIcon, ArrowUpIcon, CloseIcon, DownloadIcon, PlusIcon } from "./icons.tsx";

/** The notes counter shows once they're this close to the limit. */
const COUNT_FROM = MAX_NOTES * 0.9;
const count = new Intl.NumberFormat("en");

/** Today as 2026-12-06, in local time: the day the board was exported. */
function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const label = (item: BoardItem) => (item.text.trim() === "" ? "the empty item" : `“${item.text}”`);

/** `kept`: a kept room, whose board stays for 7 days after everyone leaves. */
export function BoardPanel({ call, view, roomName, kept, onClose, menuOpen }: {
  call: Call; view: CallView; roomName: string | null; kept: boolean; onClose: () => void; menuOpen: boolean;
}) {
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const downloadRef = useRef<HTMLButtonElement>(null);
  const addRef = useRef<HTMLInputElement>(null);
  const notesRef = useRef<HTMLTextAreaElement>(null);
  const mobile = useSidePanelFit(panelRef);
  const [draft, setDraft] = useState("");
  const [confirmingClear, setConfirmingClear] = useState(false);
  const canClear = kept && view.isHost && view.board.canClear;
  const clearRef = useRef<HTMLButtonElement>(null);
  const keepClearRef = useRef<HTMLButtonElement>(null);
  const notesComposing = useRef(false);
  const notesBase = useRef<{ text: string; start: number; end: number }>({ text: "", start: 0, end: 0 });
  const pendingNotes = useRef<NotesChange[]>([]);
  const notesClearGeneration = useRef(view.board.clearGeneration);
  const notesHadFocus = typeof document !== "undefined" && notesRef.current !== null && document.activeElement === notesRef.current;
  useLayoutEffect(() => {
    const cleared = notesClearGeneration.current !== view.board.clearGeneration;
    const wasComposing = notesComposing.current;
    notesClearGeneration.current = view.board.clearGeneration;
    notesComposing.current = false;
    pendingNotes.current = [];
    if (cleared && notesHadFocus) (wasComposing ? closeRef.current : notesRef.current)?.focus();
  }, [view.board.clearGeneration, notesHadFocus]);
  const composingItem = useRef<{ id: string; text: string; latest: string; start: number; end: number; el: HTMLInputElement } | null>(null);
  const addComposing = useRef(false);
  // What the panel last had to say (a refused edit, a finished export). Keyed, so saying it again reads it out again.
  const [said, setSaid] = useState<{ text: string; n: number } | null>(null);
  const say = (text: string) => setSaid((s) => ({ text, n: (s?.n ?? 0) + 1 }));
  const refused = (why: BoardRefusal | null) => { if (why) say(REFUSALS[why]); return why !== null; };
  const { items, notes, refusedNotes, refusedItems, refusedVotes, uncertainVotes, votes } = view.board;
  const done = items.filter((i) => i.done).length;

  // Clear any stale optimistic status (e.g. "Took back your vote") when a newer board notice arrives.
  const lastNoticeSeq = useRef(view.noticeSeq);
  useEffect(() => {
    if (view.noticeSeq !== lastNoticeSeq.current) {
      lastNoticeSeq.current = view.noticeSeq;
      if (view.board.notice) setSaid(null);
    }
  }, [view.noticeSeq, view.board.notice]);

  useEffect(() => {
    if (matchMedia("(pointer: coarse)").matches) closeRef.current?.focus();
    else addRef.current?.focus();
  }, []);

  // Read focus while the previous rows are still in the DOM. Repair it after a removal.
  const previousItems = useRef(items);
  const focusedRow = panelRef.current?.contains(document.activeElement)
    ? document.activeElement?.closest<HTMLElement>("[data-item]")?.dataset.item
    : undefined;
  useLayoutEffect(() => {
    const previous = previousItems.current;
    previousItems.current = items;
    // In Chrome, unmounting an input mid-composition skips compositionend: capture its value as a
    // draft and keep focus off editable fields so the pending IME commit stays out of "Add an item".
    let removedComposing = false;
    const activeComp = composingItem.current;
    if (activeComp && !items.some((item) => item.id === activeComp.id)) {
      composingItem.current = null;
      removedComposing = true;
      const composed = activeComp.el.value !== activeComp.text ? activeComp.el.value : activeComp.latest;
      if (composed !== activeComp.text) {
        call.board.keepItemDraft(composed, "That checklist item was removed while you were typing. Your text is saved in Unshared checklist draft.");
      }
    }
    const goneRow = focusedRow && !items.some((item) => item.id === focusedRow) ? focusedRow : undefined;
    if (!goneRow && !removedComposing) return;
    if (!removedComposing && document.activeElement !== document.body) return;
    const rowId = goneRow ?? activeComp?.id;
    const index = rowId ? previous.findIndex((item) => item.id === rowId) : -1;
    const survives = (item: BoardItem) => items.some(({ id }) => id === item.id);
    const neighbour = index >= 0
      ? (previous.slice(index + 1).find(survives) ?? previous.slice(0, index).findLast(survives))
      : undefined;
    const checkbox = neighbour && panelRef.current?.querySelector<HTMLInputElement>(`[data-item="${CSS.escape(neighbour.id)}"] .board-check`);
    if (removedComposing) {
      (checkbox || closeRef.current)?.focus();
    } else {
      (checkbox || addRef.current)?.focus();
    }
  }, [items, focusedRow, call]);

  // Effects run after paint, so a listener closed over props would miss a menu that just closed.
  const latest = useRef({ onClose, menuOpen, mobile, confirmingClear, closeClear });
  latest.current = { onClose, menuOpen, mobile, confirmingClear, closeClear };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented || latest.current.menuOpen) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (latest.current.confirmingClear) latest.current.closeClear();
        else latest.current.onClose();
      } else if (e.key === "Tab" && latest.current.mobile) {
        const active = document.activeElement;
        // The footer's last button: Download, or the host's Clear board and its check.
        const last = [...panelRef.current?.querySelectorAll<HTMLElement>(".board-export button") ?? []].at(-1) ?? downloadRef.current;
        const edge = e.shiftKey ? closeRef.current : last;
        if (active !== edge && panelRef.current?.contains(active)) return;
        e.preventDefault();
        (e.shiftKey ? last : closeRef.current)?.focus();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  // A friend's typing lands in the notes while you type too: move your caret with the text around it.
  useEffect(() => call.board.onRemoteNotes((change) => {
    const el = notesRef.current;
    if (!el) return;
    if (notesComposing.current) {
      pendingNotes.current.push(change);
      return;
    }
    if (el.value !== change.before) return;
    const { selectionStart, selectionEnd, selectionDirection, scrollTop } = el;
    el.value = change.after;
    if (document.activeElement === el) el.setSelectionRange(mapIndex(selectionStart, change.delta), mapIndex(selectionEnd, change.delta), selectionDirection ?? undefined);
    el.scrollTop = scrollTop;
  }), [call]);

  const commitNotes = (el: HTMLTextAreaElement) => {
    if (!refused(call.board.editNotes(el.value))) return;
    const kept = call.board.content.notes;
    const caret = Math.max(0, el.selectionStart - (el.value.length - kept.length));
    el.value = kept;
    el.setSelectionRange(caret, caret);
  };

  const finishNotesComposition = (el: HTMLTextAreaElement) => {
    notesComposing.current = false;
    const pending = pendingNotes.current.splice(0);
    if (pending.length === 0) {
      commitNotes(el);
      return;
    }
    const current = call.board.content.notes;
    const composed = el.value;
    const base = notesBase.current;
    if (composed === base.text) {
      el.value = current;
      return;
    }
    const { selectionStart, selectionEnd, selectionDirection, scrollTop } = el;
    const local = compositionSplice(base.text, composed, base.start, base.end);
    let mapped: TextSplice | null = local;
    for (const change of pending) {
      mapped = mapSplice(mapped, change.delta);
      if (!mapped) break;
    }
    const clamp = (index: number, max: number) => Math.max(0, Math.min(max, index));
    if (!mapped) {
      el.value = current;
      if (document.activeElement === el) {
        const caret = clamp(pending.reduce((at, change) => mapIndex(at, change.delta), local.start), current.length);
        el.setSelectionRange(caret, caret, selectionDirection ?? undefined);
      }
      el.scrollTop = scrollTop;
      call.board.keepNotesDraft(composed, "A friend edited the same part of the notes while you were typing. Your text is saved in Unshared notes draft.");
      return;
    }
    const mappedStart = mapped.start;
    const mappedEnd = mapped.start + mapped.removed;
    const next = current.slice(0, mappedStart) + mapped.inserted + current.slice(mappedEnd);
    const mapAll = (index: number) => pending.reduce((at, change) => mapIndex(at, change.delta), index);
    const mapCaret = (index: number) => {
      if (index <= local.start) return mapAll(index);
      if (index <= local.start + local.inserted.length) return mappedStart + (index - local.start);
      return mapAll(index - local.inserted.length + local.removed) + mappedStart + local.inserted.length - mappedEnd;
    };
    if (refused(call.board.editNotes(next))) {
      const kept = call.board.content.notes;
      el.value = kept;
      if (document.activeElement === el) {
        const caret = clamp(mappedStart, kept.length);
        el.setSelectionRange(caret, caret, selectionDirection ?? undefined);
      }
    } else {
      el.value = next;
      if (document.activeElement === el) {
        el.setSelectionRange(clamp(mapCaret(selectionStart), next.length), clamp(mapCaret(selectionEnd), next.length), selectionDirection ?? undefined);
      }
    }
    el.scrollTop = scrollTop;
  };

  const finishItemComposition = (id: string, el: HTMLInputElement) => {
    const started = composingItem.current?.id === id ? composingItem.current : null;
    composingItem.current = null;
    const current = call.board.content.items.find((row) => row.id === id)?.text;
    const composed = el.value;
    if (current === undefined) {
      if (started !== null && composed !== started.text) {
        call.board.keepItemDraft(composed, "That checklist item was removed while you were typing. Your text is saved in Unshared checklist draft.");
      }
      return;
    }
    if (started !== null && composed === started.text) {
      if (composed !== current) el.value = current;
      return;
    }
    let next = composed;
    let caret: number | null = null;
    if (started !== null && current !== started.text) {
      const local = compositionSplice(started.text, composed, started.start, started.end);
      const splice = rebaseSplice(started.text, current, local);
      if (!splice) {
        el.value = current;
        call.board.keepItemDraft(composed, "A friend edited that item while you were typing. Your text is saved in Unshared checklist draft.");
        return;
      }
      next = current.slice(0, splice.start) + splice.inserted + current.slice(splice.start + splice.removed);
      caret = splice.start + splice.inserted.length;
    }
    if (refused(call.board.setItemText(id, next))) {
      el.value = current;
    } else if (el.value !== next) {
      el.value = next;
      if (caret !== null && document.activeElement === el) {
        const at = Math.min(next.length, caret);
        el.setSelectionRange(at, at);
      }
    }
  };

  /** After a move or removal re-renders the list, put focus back where the keyboard user expects it. */
  const refocus = (selector: string, fallback: () => HTMLElement | null | undefined) => requestAnimationFrame(() => {
    const target = panelRef.current?.querySelector<HTMLElement>(selector);
    (target && !(target as HTMLButtonElement).disabled ? target : fallback())?.focus();
  });

  const move = (item: BoardItem, by: -1 | 1, from: "button" | "text") => {
    if (refused(call.board.move(item.id, by))) return;
    const row = `[data-item="${CSS.escape(item.id)}"]`;
    if (from === "text") refocus(`${row} .board-item-text`, () => null);
    else refocus(`${row} [data-move="${by}"]`, () => panelRef.current?.querySelector<HTMLElement>(`${row} [data-move="${-by}"]`));
  };

  const remove = (item: BoardItem, index: number) => {
    const next = items[index + 1] ?? items[index - 1];
    if (refused(call.board.remove(item.id))) return;
    say(`Removed ${label(item)}.`);
    refocus(next ? `[data-item="${CSS.escape(next.id)}"] .board-check` : ".board-add-input", () => addRef.current);
  };

  // The check opens on its safe answer. Closing it puts focus back on the button that opened it.
  const wasConfirmingClear = useRef(false);
  useEffect(() => {
    if (!canClear) {
      setConfirmingClear(false);
      if (wasConfirmingClear.current && !panelRef.current?.contains(document.activeElement)) {
        (downloadRef.current ?? addRef.current)?.focus();
      }
    } else if (confirmingClear) {
      keepClearRef.current?.focus();
    }
    wasConfirmingClear.current = canClear && confirmingClear;
  }, [canClear, confirmingClear]);
  function closeClear() {
    setConfirmingClear(false);
    requestAnimationFrame(() => clearRef.current?.focus());
  }
  const clearBoard = () => {
    call.clearBoard();
    setConfirmingClear(false);
    requestAnimationFrame(() => addRef.current?.focus());
  };

  const markdown = () => boardMarkdown(roomName ? `Board for ${roomName}, ${today()}` : `Streamroom board, ${today()}`, call.board.content);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(markdown());
      say("Copied the board as Markdown.");
    } catch {
      say("Couldn't copy the board. Use Download .md instead.");
    }
  };

  const download = () => {
    const url = URL.createObjectURL(new Blob([markdown()], { type: "text/markdown" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `streamroom-board-${today()}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    say("Downloaded the board as Markdown.");
  };

  return (
    <section ref={panelRef} class="chat board" role={mobile ? "dialog" : undefined} aria-modal={mobile ? "true" : undefined} aria-label="Board" data-testid="board-panel">
      <p class="sr-only" role="status">{said && <span key={said.n}>{said.text}</span>}</p>
      <header class="chat-head">
        <h2 class="chat-title">Board</h2>
        <button ref={closeRef} class="btn btn-ghost btn-sm" aria-label="Close board" onClick={onClose}>
          <CloseIcon width={18} height={18} />
        </button>
      </header>

      <div class="board-body">
        <BoardVotes call={call} votes={votes} refusedVotes={refusedVotes} uncertainVotes={uncertainVotes} isHost={view.isHost} refused={refused} say={say} />

        <section class="board-section" aria-labelledby="board-checklist">
          <div class="board-section-head">
            <h3 id="board-checklist" class="board-heading">Checklist</h3>
            {items.length > 0 && <span class="board-tally" data-testid="board-tally">{done} of {items.length} done</span>}
          </div>
          {items.length === 0 && <p class="board-empty">Add things to do together. Anyone in the call can tick them off.</p>}
          <ul class="board-list">
            {items.map((item, i) => (
              <li key={item.id} class={`board-item${item.done ? " is-done" : ""}`} data-item={item.id} data-testid="board-item">
                <input
                  type="checkbox"
                  class="board-check"
                  checked={item.done}
                  aria-label={`Done: ${item.text || "empty item"}`}
                  onChange={(e) => {
                    if (refused(call.board.setDone(item.id, e.currentTarget.checked))) e.currentTarget.checked = item.done;
                  }}
                />
                <div class="board-item-body">
                  <input
                    class="board-item-text"
                    value={composingItem.current?.id === item.id ? undefined : item.text}
                    maxLength={MAX_ITEM_TEXT}
                    placeholder="Empty item"
                    aria-label={`Item ${i + 1} of ${items.length}`}
                    aria-describedby={item.done && item.doneBy ? `board-by-${item.id}` : undefined}
                    data-testid="board-item-text"
                    onCompositionStart={(e) => {
                      const el = e.currentTarget;
                      composingItem.current = {
                        id: item.id, text: el.value, latest: el.value,
                        start: el.selectionStart ?? el.value.length, end: el.selectionEnd ?? el.value.length, el,
                      };
                    }}
                    onCompositionUpdate={(e) => {
                      if (composingItem.current?.id === item.id) composingItem.current.latest = e.currentTarget.value;
                    }}
                    onCompositionEnd={(e) => finishItemComposition(item.id, e.currentTarget)}
                    onInput={(e) => {
                      if (composingItem.current?.id === item.id) {
                        composingItem.current.latest = e.currentTarget.value;
                        return;
                      }
                      if (e.isComposing) return;
                      const el = e.currentTarget;
                      if (refused(call.board.setItemText(item.id, el.value))) el.value = item.text;
                    }}
                    onKeyDown={(e) => {
                      if (composingItem.current?.id === item.id || e.isComposing || e.keyCode === 229) return;
                      if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
                        e.preventDefault();
                        move(item, e.key === "ArrowUp" ? -1 : 1, "text");
                      } else if (e.key === "Enter") {
                        e.preventDefault();
                        addRef.current?.focus();
                      }
                    }}
                  />
                  {item.done && item.doneBy && (
                    <span id={`board-by-${item.id}`} class="board-item-by" data-testid="board-ticked-by">Ticked by {item.doneBy}</span>
                  )}
                </div>
                <div class="board-item-tools">
                  <button class="btn btn-ghost board-tool" data-move="-1" disabled={i === 0} aria-label={`Move ${label(item)} up`} title="Move up (Alt+↑)" onClick={() => move(item, -1, "button")}>
                    <ArrowUpIcon width={16} height={16} />
                  </button>
                  <button class="btn btn-ghost board-tool" data-move="1" disabled={i === items.length - 1} aria-label={`Move ${label(item)} down`} title="Move down (Alt+↓)" onClick={() => move(item, 1, "button")}>
                    <ArrowDownIcon width={16} height={16} />
                  </button>
                  <button class="btn btn-ghost board-tool" aria-label={`Remove ${label(item)}`} title="Remove" onClick={() => remove(item, i)}>
                    <CloseIcon width={16} height={16} />
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <form
            class="board-add"
            onSubmit={(e) => {
              e.preventDefault();
              if (addComposing.current) return;
              const text = addRef.current?.value ?? draft;
              if (!refused(call.board.addItem(text))) {
                setDraft("");
                if (addRef.current) addRef.current.value = "";
              }
            }}
          >
            <input
              ref={addRef}
              class="board-add-input"
              value={addComposing.current ? undefined : draft}
              maxLength={MAX_ITEM_TEXT}
              placeholder="Add an item"
              aria-label="Add an item"
              enterkeyhint="done"
              data-testid="board-add"
              onCompositionStart={() => { addComposing.current = true; }}
              onCompositionEnd={(e) => {
                addComposing.current = false;
                setDraft(e.currentTarget.value);
              }}
              onInput={(e) => {
                if (addComposing.current || e.isComposing) return;
                setDraft(e.currentTarget.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (addComposing.current || e.isComposing || e.keyCode === 229)) e.preventDefault();
              }}
            />
            <button class="btn btn-ghost board-tool board-add-button" type="submit" aria-label="Add item">
              <PlusIcon width={18} height={18} />
            </button>
          </form>
          {refusedItems.map(({ id, text }) => (
            <details class="board-said" key={id} open>
              <summary>Unshared checklist draft</summary>
              <input class="board-add-input board-item-draft" aria-label="Unshared checklist draft" value={text} readOnly />
              <button class="btn btn-ghost btn-sm" onClick={() => {
                call.board.dismissRefusedItem(id);
                addRef.current?.focus();
              }}>Dismiss draft</button>
            </details>
          ))}
        </section>

        <section class="board-section board-notes-section">
          <div class="board-section-head">
            <label for="board-notes" class="board-heading">Notes</label>
            {notes.length >= COUNT_FROM && (
              <span class={`board-tally${notes.length >= MAX_NOTES ? " is-full" : ""}`}>{count.format(notes.length)} of {count.format(MAX_NOTES)} characters</span>
            )}
          </div>
          <textarea
            key={view.board.clearGeneration}
            id="board-notes"
            ref={notesRef}
            class="board-notes"
            value={notesComposing.current && notesClearGeneration.current === view.board.clearGeneration ? undefined : notes}
            placeholder="Plans, links, scores. Everyone here can type at once."
            data-testid="board-notes"
            onCompositionStart={(e) => {
              notesComposing.current = true;
              const el = e.currentTarget;
              notesBase.current = { text: el.value, start: el.selectionStart ?? el.value.length, end: el.selectionEnd ?? el.value.length };
              pendingNotes.current = [];
            }}
            onCompositionEnd={(e) => finishNotesComposition(e.currentTarget)}
            onInput={(e) => {
              if (notesComposing.current || e.isComposing) return;
              commitNotes(e.currentTarget);
            }}
          />
          {refusedNotes.map(({ id, text }) => (
            <details class="board-said" key={id}>
              <summary>Unshared notes draft</summary>
              <textarea class="board-notes board-notes-draft" aria-label="Unshared notes draft" value={text} rows={3} readOnly />
              <button class="btn btn-ghost btn-sm" onClick={() => {
                call.board.dismissRefusedNotes(id);
                notesRef.current?.focus();
              }}>Dismiss draft</button>
            </details>
          ))}
        </section>
      </div>

      <footer class="board-export">
        <button class="btn btn-ghost btn-sm" data-testid="board-copy" onClick={() => void copy()}>Copy as Markdown</button>
        <button ref={downloadRef} class="btn btn-ghost btn-sm" data-testid="board-download" onClick={download}>
          <DownloadIcon width={16} height={16} /> Download .md
        </button>
        {canClear && !confirmingClear && (
          <button ref={clearRef} class="btn btn-ghost btn-sm board-clear" data-testid="board-clear" onClick={() => setConfirmingClear(true)}>
            Clear board
          </button>
        )}
        {canClear && confirmingClear && (
          <div
            class="board-clear-check"
            role="group"
            aria-labelledby="board-clear-text"
            data-testid="board-clear-confirm"
          >
            <p id="board-clear-text" class="board-clear-text">Clear the board for everyone? Its votes, checklist and notes are deleted for good.</p>
            <button ref={keepClearRef} class="btn btn-ghost btn-sm" data-testid="board-clear-cancel" onClick={closeClear}>Cancel</button>
            <button class="btn btn-sm board-clear-yes" data-testid="board-clear-yes" onClick={clearBoard}>Clear board</button>
          </div>
        )}
        {kept && view.board.canClear && <p class="board-kept" data-testid="board-kept">This board stays for 7 days after everyone leaves.</p>}
        {said && <p class="board-said" aria-hidden="true">{said.text}</p>}
        {view.board.notice && <p class="board-said" aria-hidden="true">{view.board.notice}</p>}
        <p class="board-said" role="status">{view.board.pending ? "Board changes are waiting to sync." : ""}</p>
      </footer>
    </section>
  );
}
