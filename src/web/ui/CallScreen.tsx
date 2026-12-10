import type { RefObject } from "preact";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { PRESET_IDS, sharePreset, type MemberId, type PresetId } from "../../shared/protocol.ts";
import type { Call, CallView } from "../rtc/call.ts";
import type { Draw, InkStatus } from "../rtc/draw.ts";
import { glassCommand, glassOutputName, onWindows, type Glass, type GlassState } from "../rtc/glass.ts";
import { canPickSpeaker, listMics, listSpeakers, replayerName } from "../rtc/media.ts";
import { PRESETS } from "../rtc/presets.ts";
import { BoardPanel } from "./BoardPanel.tsx";
import { ChatPanel, type Staged } from "./ChatPanel.tsx";
import { DrawLayer, paintMarks } from "./DrawLayer.tsx";
import { canShareScreen, shareLink, usesShareSheet } from "./device.ts";
import { initials, useLevel, useWakeLock } from "./hooks.ts";
import { isUndoKey, typingIn } from "./keys.ts";
import { downloading, latestNotice, leaveNote, strainNote } from "./notes.ts";
import {
  CameraIcon,
  BoardIcon,
  ChatIcon,
  ChevronIcon,
  ExpandIcon,
  GaugeIcon,
  HeadphonesIcon,
  HeadphonesOffIcon,
  LeaveIcon,
  LinkIcon,
  LockIcon,
  MicIcon,
  MicOffIcon,
  PenIcon,
  PopOutIcon,
  ScreenIcon,
  ScreenMarksIcon,
  SpeakerIcon,
  SpeakerOffIcon,
  StopScreenIcon,
  TrashIcon,
  UndoIcon,
  UnlockIcon,
} from "./icons.tsx";
import { pastedFiles } from "./preview.ts";
import { StatsPanel } from "./StatsPanel.tsx";

let nextStagedKey = 1;
/** A share back within this long after its friend's connection blipped is the same share. */
const SHARE_RETURN_MS = 30_000;
/** Snapshots longer than this on either side are scaled down, which keeps most under the chat's picture-preview size. */
const SNAPSHOT_MAX_SIDE = 1920;
/** How long "Ada pinged this screen" stays in the screen reader's status region. */
const PING_SAID_MS = 4000;

interface Share {
  id: MemberId | "self";
  name: string;
  stream: MediaStream | null;
  preset: PresetId;
  hasAudio: boolean;
  /** How loud the share's sound plays here; your own share doesn't play. */
  volume: number;
}

function sharesOf(view: CallView): Share[] {
  const remote = view.members.flatMap((m) => (m.state.share ? [{ id: m.id, name: m.name, stream: m.screen, preset: sharePreset(m.state.share), hasAudio: m.state.share.hasAudio, volume: m.shareVolume }] : []));
  const own = view.localScreen && view.self.share ? [{ id: "self" as const, name: "You", stream: view.localScreen, preset: sharePreset(view.self.share), hasAudio: false, volume: 0 }] : [];
  return [...remote, ...own];
}

export function CallScreen({ call, view }: { call: Call; view: CallView }) {
  const [stageId, setStageId] = useState<Share["id"] | null>(null);
  const [showStats, setShowStats] = useState(false);
  const [menu, setMenu] = useState<"share" | "share-quality" | "mic" | "leave" | { remove: MemberId } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [error, setErrorText] = useState<string | null>(null);
  // Counts errors raised, so the same one raised again still shows on a fullscreen share.
  const [errorSeq, setErrorSeq] = useState(0);
  const setError = (text: string | null) => { setErrorText(text); if (text) setErrorSeq((n) => n + 1); };
  // The banner shows one problem: whichever was raised last, this screen's error or the call's notice.
  const raised = useRef({ error: errorSeq, notice: view.noticeSeq, last: "notice" as "error" | "notice" });
  if (errorSeq !== raised.current.error) raised.current = { ...raised.current, error: errorSeq, last: "error" };
  if (view.noticeSeq !== raised.current.notice) raised.current = { ...raised.current, notice: view.noticeSeq, last: "notice" };
  const latestText = latestNotice(raised.current.last, error, view.notice);
  // Keyed by how many problems have been raised, not by which one shows: clearing the newest falls
  // back to an older one in the banner, which isn't news, so it isn't put on a fullscreen share.
  const raises = errorSeq + view.noticeSeq;
  const shownNotice = latestText === null ? null : { text: latestText, key: String(raises) };
  // What screen readers are told: only a problem as it's raised. The visible banner falls back on its
  // own, and text changing inside an alert would be read out as if it were new.
  // Updated while rendering on purpose, like `raised` above: Preact doesn't throw renders away.
  const announced = useRef({ raises, text: latestText });
  if (raises !== announced.current.raises) announced.current = { raises, text: latestText };
  // Cleared, or fallen back to an older one: empty it (a removal isn't read out).
  else if (latestText !== announced.current.text) announced.current = { raises, text: null };
  const focusChatInput = useRef(true);
  const callRef = useRef<HTMLDivElement>(null);
  const chatToggle = useRef<HTMLButtonElement>(null);
  // Focus goes back to the toggle on the next frame, unless the chat opened again by then (a paste).
  const closeChat = () => { setChatOpen(false); requestAnimationFrame(() => { if (!chatOpenNow.current) chatToggle.current?.focus(); }); };
  // Chat and the board share one side panel: opening one puts the other away.
  const [side, setSide] = useState<"chat" | "board" | null>(null);
  const chatOpen = side === "chat";
  const boardOpen = side === "board";
  const setChatOpen = (open: boolean) => setSide((now) => (open ? "chat" : now === "chat" ? null : now));
  const chatOpenNow = useRef(chatOpen);
  chatOpenNow.current = chatOpen;
  const boardToggle = useRef<HTMLButtonElement>(null);
  const closeBoard = () => { setSide((now) => (now === "board" ? null : now)); requestAnimationFrame(() => boardToggle.current?.focus()); };
  // Coming back to this tab is the moment someone has just started Streamroom Glass.
  useEffect(() => {
    const retry = () => {
      if (document.visibilityState === "visible") call.glass.retry();
    };
    window.addEventListener("focus", retry);
    document.addEventListener("visibilitychange", retry);
    return () => {
      window.removeEventListener("focus", retry);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [call]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const sendInFlight = useRef(false);
  const [staged, setStaged] = useState<Staged[]>([]);
  const stageFiles = (files: readonly File[]) => setStaged((now) => [...now, ...files.map((file) => ({ key: nextStagedKey++, file }))]);
  const sendChat = async () => {
    if (sendInFlight.current) return;
    const text = draft;
    const files = staged;
    // Text goes first so a caption lands above the files it introduces.
    const textSent = text.trim() === "" ? null : call.sendChat(text);
    if (files.length > 0) {
      const kept = new Set(call.shareFiles(files.map((s) => s.file)));
      setStaged((now) => [...files.filter((s) => kept.has(s.file)), ...now.filter((s) => !files.includes(s))]);
    }
    if (!textSent) return;
    sendInFlight.current = true;
    setSending(true);
    setDraft("");
    let sent = false;
    try {
      sent = await textSent;
    } catch (err) {
      console.warn(err);
    }
    sendInFlight.current = false;
    setSending(false);
    if (!sent) setDraft((typed) => (typed ? `${text}\n${typed}` : text));
  };
  const [dropping, setDropping] = useState(false);
  const shares = sharesOf(view);
  const stage = shares.find((s) => s.id === stageId) ?? shares[0] ?? null;
  const seatsTaken = view.members.length + 1;
  const room = useRoomInfo(call.roomId);

  // Newest remote share takes the stage when it appears, unless you chose the screen you're
  // watching (picked its tab, drew on it, or popped it out). Then the new one only announces itself.
  const pinned = useRef(false);
  const [unseen, setUnseen] = useState<ReadonlySet<Share["id"]>>(new Set());
  const pickStage = (id: Share["id"]) => {
    pinned.current = true;
    setStageId(id);
    setUnseen((now) => (now.has(id) ? new Set([...now].filter((u) => u !== id)) : now));
  };
  const shareKey = shares.map((s) => s.id).join(",");
  const prevKey = useRef(shareKey);
  /** Friends' shares in the order they started; members are listed in join order instead. */
  const started = useRef<Share["id"][]>(shares.flatMap((s) => (s.id === "self" ? [] : [s.id])));
  /**
   * Shares that went away moments ago. A friend whose connection blips leaves and comes back under
   * the same id: their share returns as the same share, keeping your pin and making no announcement.
   */
  const vanished = useRef(new Map<Share["id"], { at: number; pinned: boolean; onStage: boolean }>());
  useEffect(() => {
    const before = new Set(prevKey.current.split(","));
    const now = Date.now();
    for (const id of before) {
      // Only a friend who left the room: one who stopped sharing and starts again is a new share.
      const left = !view.members.some((m) => m.id === id);
      if (id !== "" && id !== "self" && left && !shares.some((s) => s.id === id)) {
        vanished.current.set(id as Share["id"], { at: now, pinned: pinned.current && stageId === id, onStage: stageId === id });
      }
    }
    for (const [id, gone] of vanished.current) if (now - gone.at > SHARE_RETURN_MS) vanished.current.delete(id);
    const live = (id: Share["id"]) => shares.some((s) => s.id === id);
    const fresh = shares.filter((s) => !before.has(s.id) && s.id !== "self");
    const back = fresh.filter((s) => vanished.current.has(s.id));
    const added = fresh.find((s) => !vanished.current.has(s.id));
    // A share that comes back keeps its place in the order; only new ones go to the end.
    started.current = [
      ...started.current.filter((id) => live(id) || vanished.current.has(id)),
      ...fresh.filter((s) => !started.current.includes(s.id)).map((s) => s.id),
    ];
    let next = stageId;
    if (!live(stageId as Share["id"])) {
      // The screen you chose stopped: follow the newest again.
      pinned.current = false;
      next = started.current.findLast(live) ?? null;
    }
    for (const share of back) {
      const gone = vanished.current.get(share.id)!;
      vanished.current.delete(share.id);
      // It goes back on stage only if it was there, and not over a screen picked, or a newer share
      // started, meanwhile.
      if (!pinned.current && (gone.pinned || (gone.onStage && share.id === started.current.findLast(live)))) {
        next = share.id;
        pinned.current = gone.pinned;
      }
    }
    if (added && pinned.current) {
      setToast(`${added.name} started sharing`);
      setUnseen((now) => new Set([...now, added.id]));
    } else if (added) next = added.id;
    setStageId(next);
    prevKey.current = shareKey;
  }, [shareKey]);
  // A friend's ping on a screen you aren't watching lights its tab and says who pinged it. It never
  // moves your stage. One on the screen you're watching is read out, since the ring can't be.
  const [pingSaid, setPingSaid] = useState<{ text: string; n: number } | null>(null);
  useEffect(() => {
    if (!pingSaid) return;
    const t = setTimeout(() => setPingSaid(null), PING_SAID_MS);
    return () => clearTimeout(t);
  }, [pingSaid]);
  const pingSeen = useRef({ stageId: stage?.id, shares, selfId: view.selfId, members: view.members });
  pingSeen.current = { stageId: stage?.id, shares, selfId: view.selfId, members: view.members };
  useEffect(
    () =>
      call.draw.onEvent((e) => {
        const { stageId: onStage, shares: live, selfId, members } = pingSeen.current;
        if (e.k !== "mark" || e.msg.t !== "ping" || e.author === selfId) return;
        const id: Share["id"] = e.msg.s === selfId ? "self" : e.msg.s;
        const target = live.find((s) => s.id === id);
        if (!target) return;
        const who = members.find((m) => m.id === e.author)?.name ?? "A friend";
        if (id === onStage) {
          setPingSaid((was) => ({ text: `${who} pinged this screen`, n: (was?.n ?? 0) + 1 }));
          return;
        }
        setUnseen((now) => (now.has(id) ? now : new Set([...now, id])));
        setToast(`${who} pinged ${id === "self" ? "your screen" : `${target.name}'s screen`}`);
      }),
    [call],
  );
  const postSnapshot = (file: File) => {
    if (call.shareFiles([file]).length === 0) setToast("Snapshot posted to chat");
  };
  // A friend sends their screen's picture only while it's on your stage, popped out and fullscreen included.
  const watching = stage && stage.id !== "self" ? (view.members.find((m) => m.id === stage.id)?.state.share?.streamId ?? null) : null;
  useEffect(() => call.setWatching(watching), [call, watching]);
  // A lamp only marks a share you haven't looked at, so it goes out on stage and when the share ends.
  useEffect(() => {
    setUnseen((now) => {
      const kept = [...now].filter((id) => id !== stage?.id && shares.some((s) => s.id === id));
      return kept.length === now.size ? now : new Set(kept);
    });
  }, [shareKey, stage?.id]);

  // The tab shows unread chat while you're in a game or another window.
  useEffect(() => {
    const base = room.name ? `${room.name} · Streamroom` : "Streamroom";
    document.title = view.unread > 0 ? `(${view.unread}) ${base}` : base;
  }, [view.unread, room.name]);
  useEffect(() => () => { document.title = "Streamroom"; }, []);
  // The quality menu belongs to a running share; it closes when the share ends.
  const sharing = view.self.share !== null;
  useEffect(() => { if (!sharing) setMenu((m) => (m === "share-quality" ? null : m)); }, [sharing]);
  // Friends still downloading your files, or unshared board work: Leave asks first, and so does closing or reloading the tab.
  const sendingTo = downloading(view);
  const boardUnsaved = {
    unsent: view.board.unsent,
    drafts: view.board.refusedNotes.length,
    otherDrafts: view.board.refusedItems.length + view.board.refusedVotes.length,
  };
  const guardLeave = sendingTo.names.length > 0 || boardUnsaved.unsent || boardUnsaved.drafts > 0 || boardUnsaved.otherDrafts > 0;
  useEffect(() => {
    if (!guardLeave) { setMenu((m) => (m === "leave" ? null : m)); return; }
    // returnValue for browsers that predate preventDefault() here.
    const guard = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = "leave"; };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [guardLeave]);
  const stayRef = useRef<HTMLButtonElement>(null);
  const leaveRef = useRef<HTMLButtonElement>(null);
  const menuBefore = useRef(menu);
  useEffect(() => {
    if (menu === "leave") stayRef.current?.focus();
    // Closing the check (Stay, Escape) puts focus back on Leave rather than losing it.
    else if (menuBefore.current === "leave" && (document.activeElement === document.body || document.activeElement === null)) leaveRef.current?.focus();
    menuBefore.current = menu;
  }, [menu]);
  const seatsRef = useRef<HTMLUListElement>(null);
  const removeConfirmRef = useRef<HTMLDivElement>(null);
  const removing = typeof menu === "object" && menu !== null ? menu.remove : null;
  const removeTargetGone = removing !== null && (!view.isHost || !view.members.some((m) => m.id === removing));
  // Read before the confirmation unmounts and the browser moves focus to the body.
  const restoreRemoveFocus = removeTargetGone && removeConfirmRef.current?.contains(document.activeElement);
  useLayoutEffect(() => {
    if (!removeTargetGone) return;
    if (restoreRemoveFocus && (document.activeElement === document.body || document.activeElement === null)) seatsRef.current?.focus();
    setMenu(null);
  }, [removeTargetGone, restoreRemoveFocus]);
  // Coming back to the tab with the chat open counts as reading it.
  useEffect(() => {
    if (!chatOpen) return;
    const seen = () => { if (!document.hidden) call.setChatOpen(true); };
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, [call, chatOpen]);

  useEffect(() => call.setChatOpen(chatOpen), [call, chatOpen]);
  useEffect(() => {
    call.setBoardOpen(boardOpen);
    if (!boardOpen) return;
    const seen = () => { if (!document.hidden) call.setBoardOpen(true); };
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, [call, boardOpen]);
  useLayoutEffect(() => {
    const media = matchMedia("(max-width: 900px)");
    const update = () => {
      for (const child of callRef.current?.children ?? []) {
        // The announcer stays live: a nudge while chat covers the call still needs reading out.
        if (child instanceof HTMLElement && !child.classList.contains("chat") && !child.classList.contains("announcer")) child.inert = side !== null && media.matches;
      }
    };
    update();
    media.addEventListener("change", update);
    const observer = new MutationObserver(update);
    if (callRef.current) observer.observe(callRef.current, { childList: true });
    return () => { media.removeEventListener("change", update); observer.disconnect(); };
  }, [side]);

  const menuOpen = useRef(false);
  menuOpen.current = menu !== null;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && menuOpen.current && !e.isComposing && e.keyCode !== 229 && !e.defaultPrevented) {
        e.preventDefault();
        setMenu(null);
        return;
      }
      if (typingIn(e.target) || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
      // A held key repeats: toggle once per press, or holding D would deafen and undeafen.
      if (e.repeat) return;
      if (e.key.toLowerCase() === "m" && view.self.hasMic) call.setMuted(!view.self.muted);
      if (e.key.toLowerCase() === "d") call.setDeafened(!view.self.deafened);
      if (e.key === "Escape") setMenu(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [call, view.self.hasMic, view.self.muted, view.self.deafened]);

  // Pasting files anywhere on the call stages them in the chat, except into another text field.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const t = e.target;
      const field = t instanceof HTMLInputElement || (t instanceof HTMLTextAreaElement && !t.classList.contains("chat-input")) || (t instanceof HTMLElement && t.isContentEditable);
      if (field) return;
      const files = pastedFiles(e.clipboardData);
      if (!files) return;
      e.preventDefault();
      stageFiles(files);
      focusChatInput.current = true;
      setChatOpen(true);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2200);
    return () => clearTimeout(t);
  }, [toast]);

  const run = (p: Promise<void>, failure: string) =>
    p.catch((err: unknown) => {
      if (err instanceof DOMException && err.name === "NotAllowedError") return; // picker cancelled
      console.warn(err);
      setError(failure);
    });

  const shareSheet = usesShareSheet();
  const screenCapture = canShareScreen();
  useWakeLock();
  const copyInvite = async () => {
    const url = `${location.origin}/r/${view.roomId}`;
    if (shareSheet && (await shareLink(url)) !== "failed") return;
    try {
      await navigator.clipboard.writeText(url);
      setToast("Invite link copied");
    } catch {
      window.prompt("Copy this invite link", url);
    }
  };

  return (
    <div
      ref={callRef}
      class={`call${stage ? " has-stage" : ""}${showStats ? " has-stats" : ""}${side !== null ? " has-chat" : ""}`}
      data-screen="call"
      data-phase={view.phase}
      onDragOver={(e) => {
        if (!e.dataTransfer?.types.includes("Files")) return;
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(e) => {
        if (e.relatedTarget === null || !e.currentTarget.contains(e.relatedTarget as Node)) setDropping(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer?.types.includes("Files")) return;
        e.preventDefault();
        setDropping(false);
        const files = [...e.dataTransfer.files];
        if (files.length === 0) return;
        stageFiles(files);
        focusChatInput.current = true;
        setChatOpen(true);
      }}
    >
      {/* Always present, so screen readers notice the text changing (a region added with its text often
          goes unread). One region per message, so one coming or going doesn't re-read the other. */}
      <div class="announcer sr-only" data-testid="announcer">
        <div role="status">{toast}</div>
        {/* Keyed, so the same friend pinging again is read out again. */}
        <div role="status" data-testid="ping-announcer">{pingSaid && <span key={pingSaid.n}>{pingSaid.text}</span>}</div>
        <div role="status">{view.mutedTalking ? mutedHint(typeof document !== "undefined" && !!fullscreenElement()) : null}</div>
        <div role="status">{view.shareStrain && view.self.share ? strainNote(view.shareStrain, sharePreset(view.self.share)) : null}</div>
        {/* Keyed by the raise, so the same problem raised again is new content and is read out again. */}
        <div role="alert" data-testid="problem-announcer">{announced.current.text && <span key={announced.current.raises}>{announced.current.text}</span>}</div>
      </div>
      <header class="rail">
        <div class="rail-left">
          <span class="wordmark">Streamroom</span>
          <span class="rail-seats" data-testid="seat-count">
            {seatsTaken} of {room.seats} seats
          </span>
          {view.locked && (
            <span class="badge" data-testid="locked-badge">
              <LockIcon width={14} height={14} /> Locked
            </span>
          )}
          {view.relayOnly && <span class="badge badge-debug">Relay only</span>}
        </div>
        <div class="rail-right">
          {toast && (
            <span class="toast" aria-hidden="true">
              {toast}
            </span>
          )}
          <button class="btn btn-ghost" onClick={() => void copyInvite()}>
            <LinkIcon /> <span class="label">{shareSheet ? "Share invite link" : "Copy invite link"}</span>
          </button>
          {view.isHost && (
            <button class="btn btn-ghost" aria-pressed={view.locked} data-testid="lock" onClick={() => call.setLocked(!view.locked)}>
              {view.locked ? <UnlockIcon /> : <LockIcon />} <span class="label">{view.locked ? "Unlock room" : "Lock room"}</span>
            </button>
          )}
          <button class="btn btn-ghost" aria-pressed={showStats} data-testid="stats-toggle" onClick={() => setShowStats(!showStats)}>
            <GaugeIcon /> <span class="label">Stats</span>
          </button>
        </div>
      </header>

      {view.phase !== "in-call" && (
        <div class="banner" role="status">
          {view.phase === "reconnecting" ? "Connection lost. Reconnecting to the room." : "Connecting to the room."}
        </div>
      )}
      {view.phase === "in-call" && view.audioBlocked && !view.self.deafened && (
        <div class="banner" role="status" data-testid="audio-blocked">
          Your browser is keeping the call silent.
          <button class="btn btn-sm" onClick={() => call.hearCall()}>
            Play sound
          </button>
        </div>
      )}
      {shownNotice && (!boardOpen || shownNotice.text !== view.board.notice) && (
        <div class="banner banner-error" data-testid="banner">
          {shownNotice.text}
          <button class="btn btn-ghost btn-sm" onClick={() => { setError(null); call.clearNotice(); }}>
            Dismiss
          </button>
        </div>
      )}

      <main class="floor">
        {stage ? (
          <Stage share={stage} shares={shares} unseen={unseen} toast={toast} notice={shownNotice} onPick={pickStage} onShareVolume={(id, v) => call.setShareVolume(id, v)} onSnapshot={postSnapshot} onError={setError} draw={call.draw} glass={call.glass} view={view} />
        ) : (
          <div class="empty-stage">
            <p class="empty-title">{view.members.length === 0 ? "You're the first one here." : "Nobody is sharing."}</p>
            <p class="empty-body">
              {view.members.length === 0
                ? `${shareSheet ? "Share the invite link with your friends." : "Copy the invite link and send it to your friends."} ${room.permanent
                  ? "This is a kept room, so the link works until the host deletes it."
                  : "The invite stays open for 1 hour after everyone leaves."}`
                : screenCapture ? "Share a screen and it lands here for everyone." : "When a friend shares a screen, it lands here."}
            </p>
          </div>
        )}

        <ul ref={seatsRef} class="seats" aria-label="People in the room" tabIndex={-1}>
          <Seat
            name={view.name}
            you
            host={view.isHost}
            muted={view.self.muted || !view.self.hasMic}
            deafened={view.self.deafened === true}
            sharing={view.self.share !== null}
            level={() => call.levelOf("self")}
          />
          {view.members.map((m) => (
            <Seat
              key={m.id}
              name={m.name}
              host={m.id === view.hostId}
              muted={m.state.muted || !m.state.hasMic}
              deafened={m.state.deafened === true}
              sharing={m.state.share !== null}
              connection={m.connection}
              away={m.away}
              level={() => call.levelOf(m.id)}
              volume={m.volume}
              onVolume={(v) => call.setVolume(m.id, v)}
              remove={view.isHost ? {
                open: removing === m.id,
                locked: view.locked,
                connected: view.phase === "in-call",
                confirmRef: removeConfirmRef,
                onAsk: () => setMenu(removing === m.id ? null : { remove: m.id }),
                onCancel: () => setMenu(null),
                onConfirm: () => {
                  // The confirmation is about to unmount under the focused button.
                  seatsRef.current?.focus();
                  setMenu(null);
                  void call.remove(m.id).then((message) => { if (message) setToast(message); });
                },
              } : undefined}
            />
          ))}
        </ul>
      </main>

      {view.localScreen && <ShareAudio call={call} view={view} onError={(message) => setError(message)} />}
      <footer class="dock">
        <div class="dock-group">
          {view.self.hasMic ? (
            <span class="mute-anchor">
              {view.mutedTalking && (
                <span class="muted-hint" aria-hidden="true" data-testid="muted-hint">
                  {mutedHint()}
                </span>
              )}
              <button
                class={`btn btn-dock${view.self.muted ? " is-off" : ""}${view.mutedTalking ? " is-nudging" : ""}`}
                aria-pressed={view.self.muted}
                data-testid="mute"
                onClick={() => call.setMuted(!view.self.muted)}
                title="Mute or unmute (M)"
              >
                {view.self.muted ? <MicOffIcon /> : <MicIcon />}
                <span class="label">{view.self.muted ? "Unmute" : "Mute"}</span>
              </button>
            </span>
          ) : (
            <button class="btn btn-dock is-off" onClick={() => void run(call.enableMic(), "Couldn't open a microphone. Check the browser's permission for this site.")}>
              <MicOffIcon />
              <span class="label">Turn on mic</span>
            </button>
          )}
          <AudioMenu
            open={menu === "mic"}
            onToggle={() => setMenu(menu === "mic" ? null : "mic")}
            hasMic={view.self.hasMic}
            mic={view.micDeviceId}
            speaker={view.speakerId}
            noiseFilter={view.canFilterNoise ? view.noiseFilter : null}
            onNoiseFilter={(on) => call.setNoiseFilter(on)}
            roomSounds={view.roomSounds}
            onRoomSounds={(on) => call.setRoomSounds(on)}
            onPickMic={(id) => {
              setMenu(null);
              void run(call.switchMic(id), "Couldn't switch to that microphone.");
            }}
            onPickSpeaker={(id) => {
              setMenu(null);
              void run(call.setSpeaker(id), "Couldn't play the call on that device. Choose another one.");
            }}
          />
          <button
            class={`btn btn-dock btn-icon${view.self.deafened ? " is-off" : ""}`}
            aria-pressed={view.self.deafened === true}
            aria-label="Deafen"
            title={view.self.deafened ? "Hear the room again (D)" : "Deafen: hear nothing and mute your mic (D)"}
            data-testid="deafen"
            onClick={() => call.setDeafened(!view.self.deafened)}
          >
            {view.self.deafened ? <HeadphonesOffIcon /> : <HeadphonesIcon />}
          </button>
        </div>

        {(view.self.share || screenCapture) && <div class="dock-group">
          {view.self.share ? (
            <>
              <button class="btn btn-dock is-live" data-testid="stop-share" onClick={() => call.stopShare()}>
                <StopScreenIcon />
                <span class="label">Stop sharing</span>
              </button>
              <div class="menu-anchor">
                <button class="btn btn-dock btn-icon" aria-expanded={menu === "share-quality"} aria-label="Change share quality" title="Change share quality" data-testid="share-quality" onClick={() => setMenu(menu === "share-quality" ? null : "share-quality")}>
                  <ChevronIcon />
                </button>
                {menu === "share-quality" && (
                  <PresetMenu
                    current={sharePreset(view.self.share)}
                    onPick={(id) => {
                      setMenu(null);
                      void run(call.setSharePreset(id), "Couldn't change the quality. Stop sharing and share again to pick another.");
                    }}
                  />
                )}
              </div>
            </>
          ) : screenCapture && (
            <div class="menu-anchor">
              <button class="btn btn-dock" aria-expanded={menu === "share"} data-testid="share" onClick={() => setMenu(menu === "share" ? null : "share")}>
                <ScreenIcon />
                <span class="label">Share screen</span>
              </button>
              {menu === "share" && (
                <PresetMenu
                  current={null}
                  onPick={(id) => {
                    setMenu(null);
                    void run(call.startShare(id), "Screen sharing didn't start. Your browser may not support it here.");
                  }}
                />
              )}
            </div>
          )}
        </div>}

        <div class="dock-group">
          <button
            ref={chatToggle}
            class="btn btn-dock chat-toggle"
            aria-pressed={chatOpen}
            aria-label={view.unread > 0 ? `Chat, ${view.unread} unread` : "Chat"}
            data-testid="chat-toggle"
            onClick={() => { focusChatInput.current = true; if (chatOpen) closeChat(); else setChatOpen(true); }}
          >
            <ChatIcon />
            <span class="label">Chat</span>
            {view.unread > 0 && !chatOpen && (
              <span class="chat-badge" aria-hidden="true" data-testid="chat-badge">
                {view.unread > 9 ? "9+" : view.unread}
              </span>
            )}
          </button>
          <button
            ref={boardToggle}
            class="btn btn-dock chat-toggle"
            aria-pressed={boardOpen}
            aria-label={view.board.unseen && !boardOpen ? "Board, changed since you last looked" : "Board"}
            data-testid="board-toggle"
            onClick={() => (boardOpen ? closeBoard() : setSide("board"))}
          >
            <BoardIcon />
            <span class="label">Board</span>
            {view.board.unseen && !boardOpen && <span class="board-dot" aria-hidden="true" data-testid="board-dot" />}
          </button>
          <div class="menu-anchor leave-anchor">
            <button
              ref={leaveRef}
              class="btn btn-dock btn-leave"
              data-testid="leave"
              aria-label="Leave"
              aria-haspopup={guardLeave ? "dialog" : undefined}
              aria-expanded={guardLeave ? menu === "leave" : undefined}
              onClick={() => { if (!guardLeave) call.leave(); else setMenu(menu === "leave" ? null : "leave"); }}
            >
              <LeaveIcon />
              <span class="label">Leave</span>
            </button>
            {menu === "leave" && guardLeave && (
              <div class="menu leave-confirm" role="dialog" aria-labelledby="leave-confirm-text" data-testid="leave-confirm">
                <p id="leave-confirm-text" class="leave-confirm-text">{leaveNote(sendingTo, boardUnsaved)}</p>
                <div class="leave-confirm-actions">
                  <button ref={stayRef} class="btn btn-ghost" data-testid="leave-stay" onClick={() => setMenu(null)}>Stay</button>
                  <button class="btn btn-leave" data-testid="leave-anyway" onClick={() => call.leave()}>Leave anyway</button>
                </div>
              </div>
            )}
          </div>
        </div>
      </footer>

      {boardOpen && <BoardPanel call={call} view={view} roomName={room.name} kept={room.permanent} onClose={closeBoard} menuOpen={menu !== null} />}
      {chatOpen && <ChatPanel call={call} view={view} onClose={closeChat} focusInput={focusChatInput.current} menuOpen={menu !== null} draft={draft} setDraft={setDraft} staged={staged} stage={stageFiles} unstage={(key) => setStaged((now) => now.filter((s) => s.key !== key))} sending={sending} send={sendChat} />}
      {dropping && (
        <div class="drop-veil" aria-hidden="true">
          <p>Drop to add to the chat</p>
        </div>
      )}
      {showStats && <StatsPanel call={call} onClose={() => setShowStats(false)} />}
    </div>
  );
}

/** How long the "ink is full" note stays on the picture. */
const INK_FULL_MS = 5000;

/** Safari on iPhone has no element fullscreen, only this one for a video. */
type AppleVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void; webkitSupportsFullscreen?: boolean };
/** Older iPads: element fullscreen behind a prefix. */
type AppleElement = HTMLElement & { webkitRequestFullscreen?: () => void };
type AppleDocument = Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => void };

function fullscreenElement(): Element | null {
  return document.fullscreenElement ?? (document as AppleDocument).webkitFullscreenElement ?? null;
}

function exitFullscreen(): void {
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  else (document as AppleDocument).webkitExitFullscreen?.();
}

/** Phones have no M key, and in fullscreen the Unmute button is out of sight. */
const mutedHint = (fullscreen = false) =>
  typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches
    ? fullscreen ? "You're muted. Leave fullscreen to unmute." : "You're muted. Tap Unmute to talk."
    : "You're muted. Press M to talk.";

interface StageProps {
  share: Share;
  shares: Share[];
  /** Shares that started while you watched another one. */
  unseen: ReadonlySet<Share["id"]>;
  /** The room's passing note ("Cy started sharing"), repeated on the stage while it's fullscreen. */
  toast: string | null;
  /**
   * The banner's problem ("Your microphone disconnected..."): one that comes up in fullscreen shows
   * there for a while. The key is new each time one is raised, even with the same text.
   */
  notice: { text: string; key: string } | null;
  onPick: (id: Share["id"]) => void;
  onShareVolume: (id: MemberId, volume: number) => void;
  /** A still of the share with everyone's marks, to post in the chat. */
  onSnapshot: (file: File) => void;
  onError: (message: string) => void;
  draw: Draw;
  glass: Glass;
  view: CallView;
}

const canPopOut = typeof document !== "undefined" && document.pictureInPictureEnabled === true;

const FRAME_EVENTS = ["loadeddata", "canplay", "playing", "resize", "emptied", "loadstart"] as const;

/** Stay within Chromium's transient activation window for picture-in-picture. */
const FIRST_FRAME_TIMEOUT_MS = 3000;

async function waitForVideoFrame(video: HTMLVideoElement, stream: MediaStream): Promise<boolean> {
  const ready = () => video.srcObject === stream && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
    && video.videoWidth > 0 && video.videoHeight > 0;
  if (ready()) return true;
  return new Promise<boolean>((resolve) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      for (const type of FRAME_EVENTS) video.removeEventListener(type, check);
      resolve(ok);
    };
    // A share's sound keeps the element playing while its picture is paused, so the first frame can
    // arrive as a resize alone. Another share taking the element ends the wait at once.
    const check = () => {
      if (video.srcObject !== stream) finish(false);
      else if (ready()) finish(true);
    };
    const timer = setTimeout(() => finish(ready()), FIRST_FRAME_TIMEOUT_MS);
    for (const type of FRAME_EVENTS) video.addEventListener(type, check);
  });
}

function Stage({ share, shares, unseen, toast, notice, onPick, onShareVolume, onSnapshot, onError, draw, glass, view }: StageProps) {
  // Fullscreen takes the whole stage, so the screen tabs and the room's notes come along.
  const stageRef = useRef<HTMLElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const stageStream = useRef(share.stream);
  stageStream.current = share.stream;
  const [drawing, setDrawing] = useState(false);
  const [poppedOut, setPoppedOut] = useState(false);
  const [full, setFull] = useState(false);
  /** Each friend's screen-sound level from before you muted it. */
  const unmuteLevels = useRef(new Map<MemberId, number>());
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const sync = () => setPoppedOut(document.pictureInPictureElement === video);
    sync();
    video.addEventListener("enterpictureinpicture", sync);
    video.addEventListener("leavepictureinpicture", sync);
    return () => {
      video.removeEventListener("enterpictureinpicture", sync);
      video.removeEventListener("leavepictureinpicture", sync);
      // A removed video leaves a frozen floating window behind.
      if (document.pictureInPictureElement === video) void document.exitPictureInPicture().catch(() => undefined);
      setPoppedOut(false);
    };
  }, [share.stream !== null]);
  useEffect(() => {
    const sync = () => setFull(fullscreenElement() === stageRef.current);
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("webkitfullscreenchange", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("webkitfullscreenchange", sync);
    };
  }, []);
  const waitForStageFrame = async (video: HTMLVideoElement, stream: MediaStream) => {
    const ready = await waitForVideoFrame(video, stream);
    // The video element is reused across shares. Drop the action if the viewer switched again.
    if (videoRef.current !== video || stageStream.current !== stream) return false;
    if (!ready) onError("The screen hasn't loaded yet. Try again when you see it.");
    return ready;
  };
  const poppingOut = useRef(false);
  const popOut = async () => {
    const video = videoRef.current;
    const stream = share.stream;
    if (!video || !stream) return;
    if (document.pictureInPictureElement === video) {
      void document.exitPictureInPicture().catch(() => undefined);
      return;
    }
    if (poppingOut.current) return;
    poppingOut.current = true;
    try {
      onPick(share.id);
      if (!await waitForStageFrame(video, stream)) return;
      await video.requestPictureInPicture();
    } catch {
      onError("Couldn't pop out the screen. Try again.");
    } finally {
      poppingOut.current = false;
    }
  };
  const fullscreen = () => {
    if (fullscreenElement()) { exitFullscreen(); return; }
    onPick(share.id);
    const stageEl = stageRef.current as AppleElement | null;
    if (stageEl?.requestFullscreen) { void stageEl.requestFullscreen().catch(() => undefined); return; }
    // Older iPads have only the prefixed call, which still keeps the marks and notes.
    if (stageEl?.webkitRequestFullscreen) { stageEl.webkitRequestFullscreen(); return; }
    // iPhone Safari can only put a video fullscreen, in its own player: the picture without marks or notes.
    // It throws until the video has a picture to show.
    const video = videoRef.current as AppleVideo | null;
    if (video?.webkitSupportsFullscreen) try { video.webkitEnterFullscreen?.(); } catch { /* Not ready yet. */ }
  };
  // Only a notice that comes up during fullscreen shows on the picture, and only for a while: an old one
  // left undismissed would otherwise cover the share with no way to close it.
  const [freshNotice, setFreshNotice] = useState<string | null>(null);
  const noticeKey = notice?.key ?? null;
  const noticeBefore = useRef(noticeKey);
  useEffect(() => {
    if (!full) { noticeBefore.current = noticeKey; setFreshNotice(null); return; }
    if (!notice) { noticeBefore.current = null; setFreshNotice(null); return; }
    if (noticeKey === noticeBefore.current) { setFreshNotice(null); return; }
    noticeBefore.current = noticeKey;
    setFreshNotice(notice.text);
    const t = setTimeout(() => setFreshNotice(null), 8000);
    return () => clearTimeout(t);
  }, [full, noticeKey]);
  const stopDrawing = useCallback(() => setDrawing(false), []);
  // Marks belong to one share: switching screens puts the pen down.
  useEffect(() => {
    setDrawing(false);
  }, [share.id]);
  const owner = share.id === "self" ? view.selfId : share.id;
  const ink = useInkStatus(draw, owner);
  const incompatible = useIncompatibleDraw(draw, owner);
  const ownerIncompatible = owner !== null && incompatible.includes(owner);
  const glassState = useGlassState(glass);
  // Refused ink says so on the picture for a moment; switching screens takes it away.
  const [inkFull, setInkFull] = useState(false);
  useEffect(() => {
    setInkFull(false);
    if (!owner) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = draw.onEvent((e) => {
      if (e.k !== "rejected" || e.share !== owner) return;
      clearTimeout(timer);
      setInkFull(true);
      timer = setTimeout(() => setInkFull(false), INK_FULL_MS);
    });
    return () => { stop(); clearTimeout(timer); };
  }, [draw, owner]);
  // Ctrl+Z (Cmd+Z on a Mac) takes back your newest stroke on the screen in front of you.
  useEffect(() => {
    if (!owner) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isUndoKey(e, typingIn(e.target))) return;
      e.preventDefault();
      draw.undo(owner);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [draw, owner]);
  const names = useMemo(
    () => new Map([...view.members.map((m) => [m.id, m.name] as const), ...(view.selfId ? [[view.selfId, view.name] as const] : [])]),
    [view.members, view.selfId, view.name],
  );
  const ping = useCallback(() => onPick(share.id), [onPick, share.id]);
  const snapping = useRef(false);
  const snapshot = async () => {
    const video = videoRef.current;
    const stream = share.stream;
    if (snapping.current || !video || !stream || !owner) return;
    snapping.current = true;
    try {
      onPick(share.id);
      if (await waitForStageFrame(video, stream)) await capture(video, owner);
    } finally {
      snapping.current = false;
    }
  };
  const capture = async (video: HTMLVideoElement, owner: MemberId) => {
    const shrink = Math.min(1, SNAPSHOT_MAX_SIDE / video.videoWidth, SNAPSHOT_MAX_SIDE / video.videoHeight);
    const w = Math.round(video.videoWidth * shrink);
    const h = Math.round(video.videoHeight * shrink);
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, w, h);
    // Marks keep the size they have on a typical stage, whatever the picture's resolution.
    paintMarks(ctx, draw.scene(owner, performance.now()), (x, y) => [x * w, y * h], Math.max(1, w / 1280), names, null);
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
    if (!blob) return;
    const whose = share.id === "self" ? view.name : share.name;
    const time = new Date().toTimeString().slice(0, 8).replaceAll(":", "-");
    onSnapshot(new File([blob], `${whose}'s screen ${time}.png`, { type: "image/png" }));
  };
  return (
    <section class={`stage${full ? " is-full" : ""}`} ref={stageRef} aria-label={`${share.name === "You" ? "Your" : `${share.name}'s`} screen`}>
      {full && (toast || (freshNotice && freshNotice === notice?.text) || view.mutedTalking) && (
        // The call's announcer reads these out; here they only need to be seen.
        <div class="stage-notes" aria-hidden="true" data-testid="stage-notes">
          {freshNotice && freshNotice === notice?.text && <span class="stage-note is-alert">{freshNotice}</span>}
          {toast && <span class="stage-note">{toast}</span>}
          {view.mutedTalking && <span class="stage-note is-alert">{mutedHint(true)}</span>}
        </div>
      )}
      <div class="stage-frame" data-testid="stage">
        {share.stream ? <Video stream={share.stream} videoRef={videoRef} /> : <p class="stage-wait">Connecting to {share.name}'s screen.</p>}
        {share.stream && owner && (
          <DrawLayer draw={draw} share={owner} selfId={view.selfId} video={videoRef} names={names} active={drawing} onExit={stopDrawing} onPing={ping} />
        )}
        {inkFull && (
          <p class="stage-note is-alert ink-full" role="status" data-testid="ink-full">
            Your ink is full here. Undo or clear to draw more.
          </p>
        )}
        <div class="stage-corner-notes">
          {share.stream && owner && <DrawCompatNote ids={incompatible} names={names} shareKey={share.id} />}
          {share.id === "self" && share.stream && <GlassNote glass={glass} />}
        </div>
        <div class="stage-caption">
          <span>{share.id === "self" ? "You are sharing" : `${share.name} is sharing`}</span>
          <span class="stage-preset">{PRESETS[share.preset].label}</span>
          {share.stream && owner && (
            <button
              class="btn btn-ghost btn-sm"
              aria-pressed={drawing}
              data-testid="draw-toggle"
              data-state={drawing && !ink.ready ? "reconnecting" : undefined}
              onClick={() => { if (!drawing) onPick(share.id); setDrawing(!drawing); }}
              aria-label={drawing ? "Stop drawing" : "Point and draw on this screen"}
              title={drawing ? "Stop drawing (Esc)" : "Point and draw. Click the screen to ping a spot."}
            >
              <PenIcon width={16} height={16} />
            </button>
          )}
          {share.stream && owner && drawing && !ink.ready && !ownerIncompatible && (
            <span class="pen-wait" role="status" data-testid="pen-reconnecting">Reconnecting…</span>
          )}
          {share.id === "self" && share.stream && <GlassToggle glass={glass} />}
          {share.stream && owner && (ink.mine || (share.id === "self" && (ink.any || glassState.k === "drawing"))) && (
            <span class="ink-tools" data-testid="ink-tools">
              {ink.mine && (
                <>
                  <button class="btn btn-ghost btn-sm" data-testid="draw-undo" onClick={() => draw.undo(owner)} aria-label="Undo your last stroke" title="Undo (Ctrl+Z)">
                    <UndoIcon width={16} height={16} />
                  </button>
                  <button class="btn btn-ghost btn-sm" data-testid="draw-clear" onClick={() => draw.clearMine(owner)} aria-label="Clear my ink" title="Clear my ink">
                    <TrashIcon width={16} height={16} />
                  </button>
                </>
              )}
              {share.id === "self" && ink.any && (
                <button class="btn btn-ghost btn-sm ink-word" data-testid="draw-wipe" onClick={() => draw.wipe()} title="Clear everyone's ink on your screen, including ink from people who left or reloaded">
                  Clear all ink
                </button>
              )}
              {share.id === "self" && glassState.k === "drawing" && (
                <button
                  class="btn btn-ghost btn-sm ink-word"
                  data-testid="glass-pen"
                  aria-pressed={glassState.pen}
                  onClick={() => glass.setPen(!glassState.pen)}
                  title={penTitle(glassState.pen, onWindows())}
                >
                  <PenIcon width={14} height={14} />
                  Pen on desktop
                </button>
              )}
            </span>
          )}
          {share.stream && owner && (
            <button class="btn btn-ghost btn-sm" data-testid="snapshot" onClick={() => void snapshot()} aria-label="Post a snapshot of this screen to the chat" title="Snapshot to chat">
              <CameraIcon width={16} height={16} />
            </button>
          )}
          {share.id !== "self" && share.hasAudio && share.stream && (
            <ShareVolume key={share.id} name={share.name} volume={share.volume} levels={unmuteLevels.current} id={share.id} onVolume={(v) => onShareVolume(share.id as MemberId, v)} />
          )}
          {canPopOut && share.stream && (
            <button class="btn btn-ghost btn-sm" aria-pressed={poppedOut} data-testid="pop-out" onClick={() => void popOut()} aria-label={poppedOut ? "Put the screen back" : "Pop out into a floating window"} title={poppedOut ? "Put back" : "Pop out"}>
              <PopOutIcon width={16} height={16} />
            </button>
          )}
          <button class="btn btn-ghost btn-sm" aria-pressed={full} onClick={fullscreen} aria-label={full ? "Exit fullscreen" : "Fullscreen"} title={full ? "Exit fullscreen" : "Fullscreen"}>
            <ExpandIcon width={16} height={16} />
          </button>
        </div>
      </div>
      {shares.length > 1 && (
        <div class="switcher" role="tablist" aria-label="Screens being shared">
          {shares.map((s) => (
            <button key={s.id} role="tab" aria-selected={s.id === share.id} class={`switcher-tab${unseen.has(s.id) ? " is-unseen" : ""}`} onClick={() => onPick(s.id)}>
              {s.id === "self" ? "Your screen" : `${s.name}'s screen`}
              {unseen.has(s.id) && <span class="sr-only"> (new activity)</span>}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/** The sound of a friend's shared screen, set apart from their voice. */
function ShareVolume({ id, name, volume, levels, onVolume }: { id: MemberId; name: string; volume: number; levels: Map<MemberId, number>; onVolume: (v: number) => void }) {
  const silent = volume === 0;
  return (
    <span class="share-volume">
      <button
        class="btn btn-ghost btn-sm"
        aria-pressed={silent}
        data-testid="share-mute"
        aria-label={silent ? `Unmute ${name}'s screen sound` : `Mute ${name}'s screen sound`}
        title={silent ? "Unmute screen sound" : "Mute screen sound"}
        onClick={() => {
          if (silent) onVolume(levels.get(id) || 1);
          else { levels.set(id, volume); onVolume(0); }
        }}
      >
        {silent ? <SpeakerOffIcon width={16} height={16} /> : <SpeakerIcon width={16} height={16} />}
      </button>
      <label>
        <span class="sr-only">Volume of {name}'s screen sound</span>
        <input type="range" min={0} max={100} step={1} data-testid="share-volume" value={Math.round(volume * 100)} onInput={(e) => onVolume(Number(e.currentTarget.value) / 100)} />
      </label>
    </span>
  );
}

function Video({ stream, videoRef }: { stream: MediaStream; videoRef?: { current: HTMLVideoElement | null } }) {
  const own = useRef<HTMLVideoElement>(null);
  const ref = videoRef ?? own;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream;
    void el.play().catch(() => undefined);
  }, [stream]);
  return <video ref={ref} class="stage-video" autoplay playsInline muted />;
}

/** The share presets. While sharing, the current one is checked and picking another switches live. */
function PresetMenu({ current, onPick }: { current: PresetId | null; onPick: (id: PresetId) => void }) {
  return (
    <div class="menu" role="menu" aria-label="Share quality">
      {PRESET_IDS.map((id) => (
        <button
          key={id}
          role={current === null ? "menuitem" : "menuitemradio"}
          aria-checked={current === null ? undefined : id === current}
          class="menu-item"
          data-testid={`preset-${id}`}
          onClick={() => onPick(id)}
        >
          <span class="menu-item-title">{PRESETS[id].label}</span>
          <span class="menu-item-hint">
            {PRESETS[id].hint}, {PRESETS[id].maxBitrate / 1_000_000} Mbps per viewer
          </span>
        </button>
      ))}
    </div>
  );
}

interface SeatProps {
  name: string;
  you?: boolean;
  host: boolean;
  muted: boolean;
  deafened: boolean;
  sharing: boolean;
  connection?: RTCPeerConnectionState | "new";
  away?: boolean;
  level: () => number;
  volume?: number;
  onVolume?: (v: number) => void;
  /** The host's way to take this friend out, behind a check. */
  remove?: {
    open: boolean;
    locked: boolean;
    connected: boolean;
    confirmRef: RefObject<HTMLDivElement | null>;
    onAsk: () => void;
    onCancel: () => void;
    onConfirm: () => void;
  };
}

function Seat({ name, you, host, muted, deafened, sharing, connection, away = false, level, volume, onVolume, remove }: SeatProps) {
  const ref = useLevel<HTMLLIElement>(level);
  const pending = away || (connection !== undefined && connection !== "connected");
  const askRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const open = remove?.open === true;
  useEffect(() => {
    if (open) cancelRef.current?.focus();
    // Closing the check (Cancel, Escape) puts focus back on Remove rather than losing it.
    else if (wasOpen.current && (document.activeElement === document.body || document.activeElement === null)) askRef.current?.focus();
    wasOpen.current = open;
  }, [open]);
  const checkId = `remove-check-${useId()}`;
  return (
    <li class={`seat${muted ? " is-muted" : ""}${pending ? " is-pending" : ""}`} ref={ref} data-testid="seat">
      <div class="seat-face" aria-hidden="true">
        {initials(name)}
        {muted && (
          <span class="seat-muted">
            {deafened ? <HeadphonesOffIcon width={14} height={14} /> : <MicOffIcon width={14} height={14} />}
          </span>
        )}
      </div>
      <div class="seat-info">
        <div class="seat-name">
          {name}
          {you && <span class="seat-you"> (you)</span>}
        </div>
        <div class="seat-meta">
          {[host && "Host", sharing && "Sharing", deafened ? "Deafened" : muted && "Muted", pending && (away || connection === "failed" || connection === "disconnected" ? "Reconnecting" : "Connecting")]
            .filter(Boolean)
            .join(", ") || "\u00a0"}
        </div>
        {onVolume && volume !== undefined && (
          <label class="seat-volume">
            <span class="sr-only">Voice volume for {name}</span>
            <input type="range" min={0} max={100} step={1} value={Math.round(volume * 100)} onInput={(e) => onVolume(Number(e.currentTarget.value) / 100)} />
          </label>
        )}
        {remove && (
          <button ref={askRef} class="btn btn-ghost btn-sm seat-remove" data-testid="seat-remove" aria-haspopup="dialog" aria-expanded={open} onClick={remove.onAsk}>
            Remove<span class="sr-only"> {name}</span>
          </button>
        )}
      </div>
      {remove && open && (
        <div ref={remove.confirmRef} class="menu leave-confirm seat-confirm" role="dialog" aria-labelledby={checkId} data-testid="remove-confirm">
          <p id={checkId} class="leave-confirm-text">
            Remove {name}?{" "}
            {!remove.connected
              ? "Wait until you reconnect to the room to remove them."
              : remove.locked ? "The room is locked, so the link won't let them back in." : "They can come back with the link unless you lock the room."}
          </p>
          <div class="leave-confirm-actions">
            <button ref={cancelRef} class="btn btn-ghost" data-testid="remove-cancel" onClick={remove.onCancel}>Cancel</button>
            <button class="btn btn-leave" data-testid="remove-confirm-button" disabled={!remove.connected} onClick={remove.onConfirm}>Remove</button>
          </div>
        </div>
      )}
    </li>
  );
}

interface AudioMenuProps {
  open: boolean;
  onToggle: () => void;
  /** Listen-only: picking a device would turn the mic on, so "Turn on mic" does that instead. */
  hasMic: boolean;
  mic: string | null;
  /** "" is the system default. */
  speaker: string;
  /** null when this browser can't filter. */
  noiseFilter: boolean | null;
  onNoiseFilter: (on: boolean) => void;
  roomSounds: boolean;
  onRoomSounds: (on: boolean) => void;
  onPickMic: (id: string) => void;
  onPickSpeaker: (id: string) => void;
}

/** Microphone and, where the browser can route playback, the device the call plays on. */
function AudioMenu({ open, onToggle, hasMic, mic, speaker, noiseFilter, onNoiseFilter, roomSounds, onRoomSounds, onPickMic, onPickSpeaker }: AudioMenuProps) {
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [speakers, setSpeakers] = useState<{ defaultLabel: string; devices: MediaDeviceInfo[] } | null>(null);
  useEffect(() => {
    if (!open) return;
    if (hasMic) void listMics().then(setMics).catch(() => undefined);
    if (canPickSpeaker()) void listSpeakers().then(setSpeakers).catch(() => undefined);
  }, [open, hasMic]);
  const echoHint = (label: string) => replayerName(label) && <span class="menu-item-hint">Replays the call, so friends hear their own voice</span>;
  return (
    <div class="menu-anchor">
      <button class="btn btn-dock btn-icon" aria-expanded={open} aria-label="Choose microphone and speaker" onClick={onToggle}>
        <ChevronIcon />
      </button>
      {open && (
        <div class="menu" role="menu" aria-label="Audio devices" data-testid="audio-menu">
          <div role="group" aria-labelledby="menu-mics" class="menu-group">
            <p id="menu-mics" class="menu-heading">Microphone</p>
            {!hasMic && <p class="menu-empty">Turn on your mic to choose one.</p>}
            {hasMic && mics.length === 0 && <p class="menu-empty">No other microphones found.</p>}
            {mics.map((d, i) => (
              <button key={d.deviceId} role="menuitemradio" aria-checked={d.deviceId === mic} class="menu-item" onClick={() => onPickMic(d.deviceId)}>
                <span class="menu-item-title">{d.label || `Microphone ${i + 1}`}</span>
              </button>
            ))}
          </div>
          {noiseFilter !== null && (
            <div role="group" aria-label="Voice" class="menu-group">
              <button role="menuitemcheckbox" aria-checked={noiseFilter} class="menu-item menu-toggle" data-testid="noise-filter" onClick={() => onNoiseFilter(!noiseFilter)}>
                <span class="menu-item-title">Filter background noise</span>
                <span class="menu-item-hint">Keeps keyboard and mouse clicks out of the call</span>
                <span class="menu-lamp" aria-hidden="true" />
              </button>
            </div>
          )}
          <div role="group" aria-label="Room" class="menu-group">
            <button role="menuitemcheckbox" aria-checked={roomSounds} class="menu-item menu-toggle" data-testid="room-sounds" onClick={() => onRoomSounds(!roomSounds)}>
              <span class="menu-item-title">Room sounds</span>
              <span class="menu-item-hint">A soft tone when a friend arrives, leaves or pings your screen, and for chat you haven't seen</span>
              <span class="menu-lamp" aria-hidden="true" />
            </button>
          </div>
          {speakers && (
            <div role="group" aria-labelledby="menu-speakers" class="menu-group">
              <p id="menu-speakers" class="menu-heading">Call plays on</p>
              <button role="menuitemradio" aria-checked={speaker === ""} class="menu-item" onClick={() => onPickSpeaker("")}>
                <span class="menu-item-title">System default{speakers.defaultLabel ? `: ${speakers.defaultLabel}` : ""}</span>
                {echoHint(speakers.defaultLabel)}
              </button>
              {speakers.devices.map((d, i) => (
                <button key={d.deviceId} role="menuitemradio" aria-checked={d.deviceId === speaker} class="menu-item" onClick={() => onPickSpeaker(d.deviceId)}>
                  <span class="menu-item-title">{d.label || `Speaker ${i + 1}`}</span>
                  {echoHint(d.label)}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ShareAudio({ call, view, onError }: { call: Call; view: CallView; onError: (message: string) => void }) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [speakers, setSpeakers] = useState<{ defaultLabel: string; devices: MediaDeviceInfo[] }>({ defaultLabel: "", devices: [] });
  const [busy, setBusy] = useState(false);
  const pickSpeaker = canPickSpeaker();
  useEffect(() => {
    const refresh = () => {
      void listMics().then(setDevices).catch(() => undefined);
      if (pickSpeaker) void listSpeakers().then(setSpeakers).catch(() => undefined);
    };
    refresh(); navigator.mediaDevices.addEventListener("devicechange", refresh);
    return () => navigator.mediaDevices.removeEventListener("devicechange", refresh);
  }, [pickSpeaker]);
  const platform = navigator.userAgent;
  const tip = /Windows/.test(platform) ? 'On Windows, share "Entire screen" and tick "Also share system audio".'
    : /Linux/.test(platform) ? 'On Linux, choose a game monitor or virtual input in Audio source.'
    : /Mac/.test(platform) ? 'On macOS with Chrome 141 or later, tick system audio.' : 'Choose an audio input in Audio source.';
  // System audio captures everything except this browser's own sound. A call played through an
  // enhancer like FxSound comes back out of FxSound's program instead, so it gets captured too.
  const sharingSystemAudio = view.audioSource === "browser" && !view.noDisplayAudio;
  const playingOn = view.speakerId ? speakers.devices.find((d) => d.deviceId === view.speakerId)?.label ?? "" : speakers.defaultLabel;
  const replayer = sharingSystemAudio ? replayerName(playingOn) : null;
  // Without restrictOwnAudio the capture records the default output, call included. Playing the
  // call on another device keeps it out.
  const callCaptured = sharingSystemAudio && view.callInDisplayAudio && !replayer && playingOn === speakers.defaultLabel;
  const strain = view.shareStrain;
  const preset = view.self.share && sharePreset(view.self.share);
  // The note goes away under the button just pressed, or by itself; hand focus to the quality menu's button.
  const keepFocus = () => document.querySelector<HTMLElement>('[data-testid="share-quality"]')?.focus();
  const strainRef = useRef<HTMLDivElement>(null);
  // Read while rendering, when the note is still on the page: removing it moves focus to <body> (and
  // fires focusout) before any effect could look.
  const focusInStrain = useRef(false);
  if (!strain) focusInStrain.current = !!strainRef.current?.contains(document.activeElement);
  useEffect(() => {
    if (strain || !focusInStrain.current) return;
    focusInStrain.current = false;
    if (document.activeElement === document.body || document.activeElement === null) keepFocus();
  }, [strain === null]);
  return <section class="share-audio" aria-label="Screen share audio">
    {strain && preset && (
      <div ref={strainRef} class="share-strain" data-testid="share-strain">
        {/* Read out by the announcer: a region mounted with its text often isn't. */}
        <p class="share-audio-warning">{strainNote(strain, preset)}</p>
        <div class="share-strain-actions">
          {strain.lower.map((lower) => (
            // One way down is the obvious move; two (from Max or Motion) are equal choices.
            <button key={lower} class={strain.lower.length === 1 ? "btn btn-primary btn-sm" : "btn btn-sm"} data-testid={`share-strain-${lower}`} disabled={busy} onClick={() => {
              keepFocus();
              setBusy(true); void call.setSharePreset(lower).catch(() => onError("Couldn't change the quality. Stop sharing and share again to pick another.")).finally(() => setBusy(false));
            }}>Switch to {PRESETS[lower].label}</button>
          ))}
          <button class="btn btn-ghost btn-sm" aria-label="Dismiss the quality warning" data-testid="share-strain-dismiss" onClick={() => { keepFocus(); call.dismissStrain(); }}>Dismiss</button>
        </div>
      </div>
    )}
    {view.noDisplayAudio && view.audioSource === "browser" && <p class="share-audio-warning" role="status" data-testid="no-sound">Your screen has no audio. {tip} You can also share a browser tab and tick "Also share tab audio".</p>}
    {replayer && <p class="share-audio-warning" role="status" data-testid="replayer-echo">The call plays through {replayer}, so your friends hear themselves in your shared sound. In "Call plays on", pick your headset or speakers.</p>}
    {callCaptured && <p class="share-audio-warning" role="status" data-testid="call-captured">Your browser can't leave the call out of your shared sound, so your friends hear themselves.{pickSpeaker ? ' In "Call plays on", pick headphones or speakers that aren\'t your system default, or share a browser tab instead.' : " Share a browser tab instead, or use Chrome or Edge on Windows or macOS."}</p>}
    <div class="share-audio-fields">
      {pickSpeaker && sharingSystemAudio && (
        <label class="share-audio-field"><span class="field-label">Call plays on</span>
          <select class="input" aria-label="Call plays on" data-testid="speaker" value={view.speakerId} disabled={busy} onChange={(e) => {
            setBusy(true); void call.setSpeaker(e.currentTarget.value).catch(() => onError("Couldn't play the call on that device. Choose another one.")).finally(() => setBusy(false));
          }}>
            <option value="">{speakers.defaultLabel ? `System default: ${speakers.defaultLabel}` : "System default"}</option>
            {speakers.devices.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `Speaker ${i + 1}`}</option>)}
          </select>
        </label>
      )}
      <label class="share-audio-field"><span class="field-label">Audio source</span>
        <select class="input" aria-label="Audio source" value={view.audioSource} disabled={busy} onChange={(e) => {
          setBusy(true); void call.switchShareAudio(e.currentTarget.value).catch(() => onError("Couldn't open that audio source. Check its permission or choose another input.")).finally(() => setBusy(false));
        }}>
          <option value="browser">Browser audio{view.noDisplayAudio ? " (not captured)" : ""}</option>
          {devices.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `Audio input ${i + 1}`}</option>)}
          <option value="none">None</option>
        </select>
      </label>
    </div>
  </section>;
}

interface RoomInfo {
  /** Chosen by the host at creation. */
  seats: number;
  /** A kept room: the link never expires. */
  permanent: boolean;
  name: string | null;
}

function useRoomInfo(roomId: string): RoomInfo {
  const [info, setInfo] = useState<RoomInfo>({ seats: 3, permanent: false, name: null });
  useEffect(() => {
    let alive = true;
    fetch(`/api/rooms/${roomId}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ max?: unknown; permanent?: unknown; name?: unknown }>) : null))
      .then((p) => {
        if (!alive || !p) return;
        setInfo({
          seats: typeof p.max === "number" ? p.max : 3,
          permanent: p.permanent === true,
          name: typeof p.name === "string" && p.name.trim() !== "" ? p.name : null,
        });
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [roomId]);
  return info;
}

/** Whether our ink reaches this share, and whose ink is on it. Re-renders only when that changes. */
function useInkStatus(draw: Draw, share: MemberId | null): InkStatus {
  const read = (): InkStatus => (share ? draw.status(share) : { ready: false, mine: false, any: false });
  const [status, setStatus] = useState(read);
  useEffect(() => {
    const sync = () => {
      const next = read();
      setStatus((now) => (now.ready === next.ready && now.mine === next.mine && now.any === next.any ? now : next));
    };
    sync();
    return draw.subscribe(sync);
  }, [draw, share]);
  return status;
}

/** Peers on this share running an older incompatible draw version. */
function useIncompatibleDraw(draw: Draw, share: MemberId | null): MemberId[] {
  const read = (): MemberId[] => (share ? draw.incompatible(share) : []);
  const [ids, setIds] = useState<MemberId[]>(read);
  useEffect(() => {
    const sync = () => {
      const next = read();
      setIds((now) => (now.length === next.length && now.every((id, i) => id === next[i]) ? now : next));
    };
    sync();
    return draw.subscribe(sync);
  }, [draw, share]);
  return ids;
}

/** Calm note shown when someone on the staged share is running an older Streamroom tab. */
function DrawCompatNote({ ids, names, shareKey }: { ids: readonly MemberId[]; names: ReadonlyMap<MemberId, string>; shareKey: Share["id"] }) {
  const key = `${shareKey}:${ids.join(",")}`;
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (ids.length === 0 || dismissed === key) return null;
  const labels = ids.map((id) => names.get(id) || "Someone on this call");
  const who =
    labels.length === 1
      ? `${labels[0]} is`
      : labels.length === 2
        ? `${labels[0]} and ${labels[1]} are`
        : `${labels[0]}, ${labels[1]} and ${labels.length - 2} ${labels.length - 2 === 1 ? "other" : "others"} are`;
  return (
    <div class="draw-compat-note" role="status" data-testid="draw-compat-note">
      <p>{who} on an older version of Streamroom. Ask them to reload to draw together.</p>
      <button class="btn btn-ghost btn-sm" onClick={() => setDismissed(key)} aria-label="Dismiss version notice">
        Dismiss
      </button>
    </div>
  );
}

function useGlassState(glass: Glass): GlassState {
  const [state, setState] = useState(glass.state);
  useEffect(() => {
    setState(glass.state);
    return glass.subscribe(setState);
  }, [glass]);
  return state;
}

function GlassToggle({ glass }: { glass: Glass }) {
  const state = useGlassState(glass);
  const label = state.k === "drawing" ? `Marks show on your desktop (${state.output}). Turn off` : "Show marks on my desktop";
  // Lit only while marks really show; muted while waiting; the attention color when something needs doing.
  const look = !glass.on ? "off" : state.k === "drawing" ? "drawing" : state.k === "connecting" || state.k === "not-monitor" ? "pending" : "attention";
  return (
    <button
      class="btn btn-ghost btn-sm glass-toggle"
      aria-pressed={glass.on}
      data-state={look}
      data-testid="glass-toggle"
      onClick={() => glass.setEnabled(!glass.on)}
      aria-label={label}
      title={label}
    >
      <ScreenMarksIcon width={16} height={16} />
    </button>
  );
}

/** The desktop pen's tooltip. On Windows, Glass has its own key for the pen while the marks show. */
function penTitle(on: boolean, windows: boolean): string {
  if (windows) return on ? "Put the desktop pen away (or press Done, Esc or Win+Alt+P there)" : "Draw straight on your desktop (or press Win+Alt+P)";
  return on ? "Put the desktop pen away (or press Done or Esc there)" : "Draw straight on your desktop";
}

/** What stands between the person and marks on their desktop, and what to do about it. */
function GlassNote({ glass }: { glass: Glass }) {
  const state = useGlassState(glass);
  const [copy, setCopy] = useState<"idle" | "done" | "failed">("idle");
  let text: string;
  let command: string | null = null;
  let after: string | null = null;
  let quiet = false;
  switch (state.k) {
    case "off":
    case "idle":
    case "drawing":
      return null;
    case "connecting":
      text = "Connecting to Streamroom Glass.";
      quiet = true;
      break;
    case "missing":
      text = "Streamroom couldn't reach Streamroom Glass on this computer. If it isn't running, start it with:";
      command = glassCommand(location.origin, undefined, onWindows());
      after = "If it is running, check that it was started with this address, and that this site may connect to apps on this computer (site settings, next to the address bar).";
      break;
    case "outdated":
      text = "This Streamroom Glass doesn't match this Streamroom. Update it, then turn this off and on.";
      break;
    case "replaced":
      text = "Another Streamroom tab is using Streamroom Glass. Turn this off and on to use it here.";
      break;
    case "not-monitor":
      text = state.surface
        ? "Share an entire screen to see marks on your desktop, or turn this off."
        : "This browser doesn't say what you're sharing. Use Chrome or Edge to see marks on your desktop, or turn this off.";
      quiet = true;
      break;
    case "unplaced":
      if (state.why === "ambiguous") {
        const list = state.outputs.length ? ` (${state.outputs.join(", ")})` : "";
        text = `More than one monitor has the shape of your share${list}. Stop Streamroom Glass with Ctrl+C and start it again with the one you share, for example:`;
        const example = state.outputs.map(glassOutputName).find((name): name is string => name !== undefined) ?? "NAME";
        command = glassCommand(location.origin, example, onWindows());
      } else {
        const list = state.outputs.length ? `, and your monitors are ${state.outputs.join(", ")}` : "";
        text = `Streamroom Glass can't tell which monitor this is: your share is ${state.share}${list}. Share a whole monitor, and if you started Streamroom Glass with --output, check the name.`;
      }
      break;
  }
  const copyCommand = () => {
    if (!command) return;
    const done = (result: "done" | "failed") => {
      setCopy(result);
      setTimeout(() => setCopy("idle"), 2000);
    };
    if (!navigator.clipboard) return done("failed");
    navigator.clipboard.writeText(command).then(() => done("done"), () => done("failed"));
  };
  return (
    <div class="glass-note" role="status" data-testid="glass-note" data-tone={quiet ? "quiet" : "attention"}>
      <p>{text}</p>
      {command && (
        <div class="glass-command">
          <code>{command}</code>
          <button class="btn btn-ghost btn-sm" onClick={copyCommand}>
            {copy === "done" ? "Copied" : copy === "failed" ? "Select it to copy" : "Copy"}
          </button>
        </div>
      )}
      {after && <p class="glass-after">{after}</p>}
    </div>
  );
}
