import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { MAX_CHAT_TEXT, type ChatEntry, type FileMeta, type MemberId } from "../../shared/protocol.ts";
import type { Call, CallView } from "../rtc/call.ts";
import { previewKind } from "../rtc/files.ts";
import { downloadKey, type IncomingView, type SendView } from "../rtc/transfers.ts";
import { initials } from "./hooks.ts";
import { AttachIcon, CloseIcon, DownloadIcon, SendIcon } from "./icons.tsx";
import { usePreviewUrl } from "./preview.ts";
import { linkify } from "./linkify.ts";
import { entryKey, firstArrived, firstMissedOf, missed, type FirstMissed } from "./missed.ts";

/** A file picked, pasted or dropped, waiting in the composer until Send. */
export interface Staged {
  key: number;
  file: File;
}

/** Consecutive messages from one person within this window share a header. */
const GROUP_MS = 5 * 60_000;

interface Group {
  from: MemberId;
  name: string;
  at: number;
  entries: ChatEntry[];
}

function groupsOf(chat: ChatEntry[]): Group[] {
  const groups: Group[] = [];
  for (const entry of chat) {
    const last = groups.at(-1);
    const lastAt = last?.entries.at(-1)?.at ?? 0;
    if (last && last.from === entry.from && entry.at - lastAt < GROUP_MS) last.entries.push(entry);
    else groups.push({ from: entry.from, name: entry.name, at: entry.at, entries: [entry] });
  }
  return groups;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/** Screen readers read the whole live region; a long paste would drown out the call. */
const ANNOUNCE_CHARS = 140;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function clip(text: string, max: number): string {
  const chars = Array.from(graphemes.segment(text), (s) => s.segment);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

export function ChatPanel({ call, view, onClose, focusInput, menuOpen, draft, setDraft, staged, stage, unstage, sending, send }: {
  call: Call; view: CallView; onClose: () => void; focusInput: boolean; menuOpen: boolean;
  draft: string; setDraft: (text: string) => void;
  staged: Staged[]; stage: (files: readonly File[]) => void; unstage: (key: number) => void;
  sending: boolean; send: () => void;
}) {
  const [mobile, setMobile] = useState(() => matchMedia("(max-width: 900px)").matches);
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const pinned = useRef(true);
  // The first of friends' messages that arrived while the reader was scrolled up (see missed.ts).
  // The count is read from the chat itself, so it can't drift from what's there.
  const [firstMissed, setFirstMissed] = useState<FirstMissed | null>(null);
  const lastSeen = useRef<string | null>(view.chat.length ? entryKey(view.chat.at(-1)!) : null);
  const { count: missedCount, target: missedTarget } = missed(view.chat, view.ownIds, firstMissed);
  const [viewing, setViewing] = useState<{ url: string; name: string } | null>(null);
  const groups = groupsOf(view.chat);
  const last = view.chat.at(-1);
  const announcement = last && !view.ownIds.has(last.from) ? `${last.name}: ${last.body.kind === "text" ? clip(last.body.text, ANNOUNCE_CHARS) : "shared a file"}` : "";

  useEffect(() => {
    if (matchMedia("(pointer: coarse)").matches) closeRef.current?.focus();
    else if (focusInput) inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const viewport = window.visualViewport;
    const update = () => {
      const panel = panelRef.current;
      if (!panel) return;
      const narrow = matchMedia("(max-width: 900px)").matches;
      setMobile(narrow);
      if (narrow && viewport) {
        if (Math.abs(viewport.scale - 1) > 0.01) return;
        panel.style.height = `${viewport.height}px`;
        panel.style.top = `${viewport.offsetTop}px`;
      } else { panel.style.height = ""; panel.style.top = ""; }
    };
    update();
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, []);

  const newestKey = view.chat.length ? entryKey(view.chat.at(-1)!) : null;
  // Follow new messages unless the reader has scrolled up to read older ones.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list && pinned.current) list.scrollTop = list.scrollHeight;
  }, [newestKey]);

  // In the same layout pass as the follow above: a message shown at the bottom counts as seen even
  // if the reader scrolls up before the next frame.
  useLayoutEffect(() => {
    if (pinned.current) { lastSeen.current = newestKey; return; }
    const { fresh, replaced } = firstArrived(view.chat, view.ownIds, lastSeen.current);
    lastSeen.current = newestKey;
    // A replaced history (a rejoin) has nothing to point back to: start over from here.
    if (replaced) setFirstMissed(null);
    else if (fresh) setFirstMissed((f) => f ?? firstMissedOf(fresh));
  }, [newestKey]);

  const jumpToMissed = () => {
    const list = listRef.current;
    if (!list) return;
    const entry = missedTarget && list.querySelector<HTMLElement>(`[data-key="${CSS.escape(entryKey(missedTarget))}"]`);
    if (entry) {
      // A friend's first line in a run sits under their name: show the name too.
      const group = entry.closest(".chat-group");
      const top = group && group.querySelector("[data-key]") === entry ? group : entry;
      list.scrollTop += top.getBoundingClientRect().top - list.getBoundingClientRect().top - 12;
      // Focus the message itself, so a screen reader reads it and the keys scroll the log; it
      // doesn't raise a phone's keyboard the way the composer would.
      entry.tabIndex = -1;
      entry.focus({ preventScroll: true });
    } else {
      list.scrollTop = list.scrollHeight;
      inputRef.current?.focus({ preventScroll: true });
    }
    // Decide now, not on the next frame's scroll event: a message arriving meanwhile follows or not.
    pinned.current = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
    setFirstMissed(null);
  };

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) list.scrollTop = list.scrollHeight;
      // Grown so the rest fits (a rotation, a wider window): at the bottom without a scroll event.
      // Same margin as onScroll, which also covers the pill's own height.
      else if (list.scrollHeight - list.scrollTop - list.clientHeight < 48) { pinned.current = true; setFirstMissed(null); }
    });
    observer.observe(list);
    for (const child of list.children) observer.observe(child);
    return () => observer.disconnect();
  }, [view.chat]);

  // Effects run after paint, so a listener closed over props would miss a menu that just closed.
  const latest = useRef({ onClose, menuOpen, viewing });
  latest.current = { onClose, menuOpen, viewing };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.keyCode === 229 || e.defaultPrevented || latest.current.menuOpen || latest.current.viewing) return;
      e.preventDefault();
      latest.current.onClose();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight}px`;
  }, [draft]);

  return (
    <div ref={panelRef} class="chat" role={mobile ? "dialog" : undefined} aria-modal={mobile ? "true" : undefined} aria-label="Chat" data-testid="chat-panel">
      <p class="sr-only" role="status" aria-live="polite">{announcement && <span key={last?.seq}>{announcement}</span>}</p>
      <header class="chat-head">
        <h2 class="chat-title">Chat</h2>
        <button ref={closeRef} class="btn btn-ghost btn-sm" aria-label="Close chat" onClick={onClose}>
          <CloseIcon width={18} height={18} />
        </button>
      </header>

      <div
        class="chat-log"
        data-testid="chat-log"
        ref={listRef}

        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          if (pinned.current) setFirstMissed(null);
        }}
      >
        <p class="chat-lifetime">Messages stay while anyone is in the room. Files go straight from the sender's browser and are never uploaded.</p>
        {groups.length === 0 && <p class="chat-empty">Nothing here yet. Say hello, or drop or paste a file anywhere on the call to share it.</p>}
        {groups.map((g) => {
          const own = view.ownIds.has(g.from);
          return (
            <section key={g.entries[0]!.seq} class={`chat-group${own ? " is-own" : ""}`}>
              <div class="chat-face" aria-hidden="true">
                {initials(g.name)}
              </div>
              <div class="chat-runs">
                <p class="chat-who">
                  <span class="chat-name">{own ? "You" : g.name}</span> <time class="chat-time" dateTime={new Date(g.at).toISOString()}>{clock.format(g.at)}</time>
                </p>
                {g.entries.map((e) =>
                  e.body.kind === "text" ? (
                    <p key={e.seq} class="chat-text" data-testid="chat-message" data-key={entryKey(e)}>
                      {linkify(e.body.text).map((run, i) =>
                        run.href ? <a key={i} class="chat-link" href={run.href} target="_blank" rel="noopener noreferrer">{run.text}</a> : run.text,
                      )}
                    </p>
                  ) : (
                    <FileCard key={e.seq} call={call} view={view} entry={e} file={e.body.file} own={own} onView={setViewing} />
                  ),
                )}
              </div>
            </section>
          );
        })}
        {missedCount > 0 && (
          <button type="button" class="btn btn-primary btn-sm chat-missed" data-testid="chat-missed" aria-label={`Jump to ${missedCount === 1 ? "1 new message" : `${missedCount} new messages`}`} onClick={jumpToMissed}>
            {missedCount === 1 ? "1 new message" : `${missedCount} new messages`}
          </button>
        )}
      </div>

      {staged.length > 0 && (
        <ul class="tray" aria-label="Files to send" data-testid="chat-tray">
          {staged.map((s) => (
            <StagedTile key={s.key} file={s.file} onRemove={() => { unstage(s.key); inputRef.current?.focus(); }} />
          ))}
        </ul>
      )}

      <form
        class="chat-compose"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          data-testid="chat-file-input"
          onChange={(e) => {
            const files = [...(e.currentTarget.files ?? [])];
            e.currentTarget.value = "";
            if (files.length > 0) stage(files);
            inputRef.current?.focus();
          }}
        />
        <button type="button" class="btn btn-ghost chat-attach" aria-label="Add files" title="Add files" onClick={() => fileRef.current?.click()}>
          <AttachIcon />
        </button>
        <label class="chat-field">
          <span class="sr-only">Message</span>
          <textarea
            ref={inputRef}
            class="chat-input"
            rows={1}
            maxLength={MAX_CHAT_TEXT}
            placeholder={staged.length > 0 ? "Add a message" : "Message the room"}
            data-testid="chat-input"
            value={draft}
            onInput={(e) => setDraft(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                send();
              }
            }}
          />
        </label>
        <button class="btn btn-primary chat-send" aria-label="Send" disabled={sending || (draft.trim() === "" && staged.length === 0)} data-testid="chat-send">
          <SendIcon />
        </button>
      </form>
      {viewing && <Viewer {...viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}

function StagedTile({ file, onRemove }: { file: File; onRemove: () => void }) {
  const kind = previewKind(file.type);
  const { url, failed } = usePreviewUrl(file, file.type);
  const dot = file.name.lastIndexOf(".");
  const extension = dot > 0 ? file.name.slice(dot, dot + 6) : "file";
  return (
    <li class="tray-item" data-testid="chat-staged" data-name={file.name} title={`${file.name}, ${bytes(file.size)}`}>
      <div class={`tray-frame${url ? " has-picture" : ""}`}>
        {url && kind === "image" && <img src={url} alt="" onError={failed} />}
        {url && kind === "video" && <video src={url} muted preload="metadata" onError={failed} />}
        {!url && <span class="tray-extension">{extension}</span>}
      </div>
      <p class="tray-name">{file.name}</p>
      <button type="button" class="tray-remove" aria-label={`Remove ${file.name}`} onClick={onRemove}>
        <CloseIcon width={14} height={14} />
      </button>
    </li>
  );
}

/** A picture blown up over the call. Escape, a click anywhere, or the close button puts it away. */
function Viewer({ url, name, onClose }: { url: string; name: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const opener = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      class="viewer"
      aria-label={name}
      data-testid="file-viewer"
      onClick={onClose}
      onCancel={(e) => { e.preventDefault(); onClose(); }}
    >
      <img src={url} alt={name} />
      <p class="viewer-caption">
        <span>{name}</span>
        <button type="button" class="btn btn-ghost btn-sm" aria-label="Close picture" onClick={onClose}>
          <CloseIcon width={18} height={18} />
        </button>
      </p>
    </dialog>
  );
}

// ---------------------------------------------------------------------------
// File cards

type CardState =
  | { kind: "offer"; sends: SendView[] }
  | { kind: "withdrawn" }
  | { kind: "available" }
  | { kind: "unavailable" }
  | ({ kind: "incoming" } & IncomingView);

function cardState(view: CallView, entry: ChatEntry, file: FileMeta, own: boolean): CardState {
  if (own) {
    if (entry.from !== view.selfId || !view.transfers.offered.has(file.id)) return { kind: "withdrawn" };
    return { kind: "offer", sends: view.transfers.outgoing.get(file.id) ?? [] };
  }
  const incoming = view.transfers.incoming.get(downloadKey(entry.from, file.id));
  if (incoming) return { kind: "incoming", ...incoming };
  return view.members.some((m) => m.id === entry.from) ? { kind: "available" } : { kind: "unavailable" };
}

function FileCard({ call, view, entry, file, own, onView }: {
  call: Call; view: CallView; entry: ChatEntry; file: FileMeta; own: boolean; onView: (picture: { url: string; name: string }) => void;
}) {
  const state = cardState(view, entry, file, own);
  const kind = previewKind(file.mime);
  const local = state.kind === "offer" ? call.localFile(file.id) : state.kind === "incoming" && state.phase === "done" ? state.blob : null;
  const { url, failed } = usePreviewUrl(local, file.mime);
  const sender = entry.name;
  const dot = file.name.lastIndexOf(".");
  const extension = dot > 0 ? file.name.slice(dot) : "";
  const stem = extension ? file.name.slice(0, dot) : file.name;
  const progress = state.kind === "incoming" && "received" in state ? state.received / file.size : state.kind === "incoming" && state.phase === "done" ? 1 : 0;
  const stateName = state.kind === "incoming" ? state.phase : state.kind;
  const present = view.members.some((m) => m.id === entry.from);

  let status: preact.ComponentChildren;
  let actions: preact.ComponentChildren = null;
  switch (state.kind) {
    case "offer": {
      const names = new Map(view.members.map((m) => [m.id, m.name]));
      status =
        state.sends.length === 0 ? (
          "Shared from this tab. Keep it open until your friends have it."
        ) : (
          <span class="file-sends">
            {state.sends.map((s) => (
              <span key={s.to}>
                {names.get(s.to) ?? "Someone"}{" "}
                {s.phase === "sending" ? <span class="file-num">{percent(s.sent / file.size)}</span> : s.phase === "queued" ? "is waiting" : s.phase === "sent" ? "is checking it" : "has it"}
              </span>
            ))}
          </span>
        );
      actions = (
        <button class="btn btn-ghost btn-sm" onClick={() => call.unshareFile(file.id)}>
          Stop sharing
        </button>
      );
      break;
    }
    case "withdrawn":
      status = "No longer shared. Share it again if someone still needs it.";
      break;
    case "available":
      status = `From ${sender}`;
      actions = (
        <button class="btn btn-sm file-get" onClick={() => call.download(entry)}>
          <DownloadIcon width={16} height={16} /> Download
        </button>
      );
      break;
    case "unavailable":
      status = `${sender} left, so this file can't be downloaded.`;
      break;
    case "incoming":
      switch (state.phase) {
        case "requesting":
          status = `Asking ${sender}`;
          break;
        case "receiving":
          status = (
            <>
              <span class="file-num">{percent(progress)}</span>
              {state.bytesPerSec > 0 && <span class="file-num file-rate">{bytes(state.bytesPerSec)}/s</span>}
            </>
          );
          break;
        case "paused":
          status = `Paused at ${percent(progress)}. It picks up again when ${sender} reconnects.`;
          break;
        case "done":
          status = "Ready to save";
          break;
        case "failed":
          status = failure(state.reason, sender, present);
          break;
      }
      actions =
        state.phase === "done" ? (
          <>
            <button class="btn btn-sm btn-primary" onClick={() => save(state.blob, file.name)}>
              Save
            </button>
            <button class="btn btn-ghost btn-sm" aria-label={`Dismiss ${file.name}`} title="Remove from memory" onClick={() => call.discardDownload(entry.from, file.id)}>
              <CloseIcon width={16} height={16} />
            </button>
          </>
        ) : state.phase === "failed" ? (
          present && (
            <button class="btn btn-sm" onClick={() => call.download(entry)}>
              Try again
            </button>
          )
        ) : (
          <>
            {state.phase === "paused" && (
              <button class="btn btn-sm" onClick={() => call.resumeDownload(entry.from, file.id)}>
                Resume
              </button>
            )}
            <button class="btn btn-ghost btn-sm" onClick={() => call.discardDownload(entry.from, file.id)}>
              Cancel
            </button>
          </>
        );
      break;
  }

  const preview =
    url && kind === "image" ? (
      <button type="button" class="file-preview" aria-label={`View ${file.name}`} data-testid="file-preview" onClick={() => onView({ url, name: file.name })}>
        <img src={url} alt="" onError={failed} />
      </button>
    ) : url && kind === "video" ? (
      <div class="file-preview">
        <video src={url} controls preload="metadata" aria-label={file.name} data-testid="file-preview" onError={failed} />
      </div>
    ) : null;

  return (
    <div class="file-entry" data-key={entryKey(entry)}>
    {preview}
    <article
      class={`file is-${stateName}`}
      style={{ "--progress": progress.toFixed(4) }}
      data-testid="file-card"
      data-state={stateName}
      data-name={file.name}
      data-received={state.kind === "incoming" && "received" in state ? state.received : undefined}
    >
      <span class="sr-only" role="status">{state.kind === "incoming" && state.phase === "done" ? `${file.name} is ready to save` : state.kind === "incoming" && state.phase === "failed" ? `${file.name} failed` : ""}</span>
      <div class="file-main">
        <p class="file-name" title={file.name}>
          <span class="file-stem">{stem}</span><span class="file-extension">{extension}</span>
        </p>
        <p class="file-meta">
          <span class="file-num">{bytes(file.size)}</span>
          <span class="file-status" role={state.kind === "incoming" && state.phase === "failed" ? "alert" : undefined}>
            {status}
          </span>
        </p>
      </div>
      {actions && <div class="file-actions">{actions}</div>}
    </article>
    </div>
  );
}

function failure(reason: string, sender: string, present: boolean): string {
  switch (reason) {
    case "gone":
      return present ? `${sender} stopped sharing this file.` : `${sender} left before the file finished.`;
    case "mismatch":
      return "The file arrived damaged and was thrown away.";
    case "memory":
      return "This browser ran out of memory for the file.";
    default:
      return "The transfer broke off.";
  }
}

/** Always a download with a generic type: a blob URL opened in a tab would run on this site's origin. */
function save(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function percent(fraction: number): string {
  return `${Math.floor(Math.min(1, Math.max(0, fraction)) * 100)}%`;
}

export function bytes(n: number): string {
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}
