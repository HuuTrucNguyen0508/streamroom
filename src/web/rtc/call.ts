// The call: signaling + one PeerLink per remote member + local media. No DOM rendering here;
// the UI subscribes to `view` snapshots and calls the action methods.

import {
  MAX_FILE_BYTES,
  RESUME_GRACE_MS,
  cleanName,
  isMemberId,
  parseChatBody,
  parseFileMeta,
  randomId,
  sharePreset,
  type ChatBody,
  type ChatEntry,
  type FileId,
  type MemberId,
  type MemberInfo,
  type MemberState,
  type PresetId,
  type RoomId,
  type ServerMessage,
  type ShareState,
  type SignalData,
} from "../../shared/protocol.ts";
import { AudioEngine, type Meter } from "./audio.ts";
import { Voice } from "./denoise.ts";
import { Cues, type Cue } from "./cues.ts";
import { MutedTalk, TALK_SAMPLE_MS } from "./talk.ts";
import { LOWER_PRESET, STRAIN_SAMPLE_MS, ShareStrain, type StrainReason } from "./strain.ts";
import { canPickSpeaker, capturesCallAudio, getMic, getScreen, micConstraints, saveMic, speakerBehindReplayer } from "./media.ts";
import { PeerLink, type SendOptions } from "./peer.ts";
import { AUDIO_MAX_BITRATE, PRESETS } from "./presets.ts";
import { Signaling } from "./signaling.ts";
import { StatsSampler, type MediaLabel, type PeerStats } from "./stats.ts";
import { PREVIEW_FETCH_BYTES, previewKind } from "./files.ts";
import { FileTransfers, downloadKey, type TransfersView } from "./transfers.ts";
import { DRAW_LABEL, Draw } from "./draw.ts";
import { Glass } from "./glass.ts";
import { TokenBucket } from "./bucket.ts";
import { BOARD_PROTOCOL_VERSION } from "../../shared/board.ts";
import { Board, type BoardContent } from "./board.ts";
import { voterKey } from "../../shared/votes.ts";

/** "gone": the room no longer exists (expired, deleted by its host, or lost in a server restart). */
export type Phase = "idle" | "connecting" | "in-call" | "reconnecting" | "full" | "locked" | "left" | "gone" | "removed";

export interface RemoteView {
  id: MemberId;
  name: string;
  state: MemberState;
  connection: RTCPeerConnectionState | "new";
  /** Their signaling dropped; the call to them carries on while they reconnect. */
  away: boolean;
  /** Their voice. */
  volume: number;
  /** Their shared screen's sound. */
  shareVolume: number;
  screen: MediaStream | null;
}

/** After two recoveries this close together, a third drop stops recovering: the device keeps dropping. */
const MIC_FLAP_MS = 10_000;
const MIC_GONE = "Your microphone disconnected. Plug it back in, then choose Turn on mic.";

const removalDropped = (name: string): string => `${name} wasn't removed because the connection dropped. Try again.`;

export interface CallView {
  phase: Phase;
  roomId: RoomId;
  selfId: MemberId | null;
  name: string;
  isHost: boolean;
  hostId: MemberId | null;
  locked: boolean;
  self: MemberState;
  micDeviceId: string | null;
  /** Noise filter (GTCRN) on the outgoing voice, keeping keyboard and mouse clicks out of the call. */
  noiseFilter: boolean;
  /** False when this browser can't run the filter. */
  canFilterNoise: boolean;
  /** Tones when a friend arrives or leaves, and for chat while it's out of sight. */
  roomSounds: boolean;
  /** Where the call plays; "" is the system default. */
  speakerId: string;
  localScreen: MediaStream | null;
  audioSource: string;
  noDisplayAudio: boolean;
  /** The share's system audio would carry the call back to friends (see capturesCallAudio). */
  callInDisplayAudio: boolean;
  members: RemoteView[];
  relayOnly: boolean;
  notice: string | null;
  /** Bumped each time a notice is raised, so the same text raised again counts as new. */
  noticeSeq: number;
  /** You've been talking while muted; shown once per mute. */
  mutedTalking: boolean;
  /** The browser is holding friends' sound back until the user taps (see hearCall). */
  audioBlocked: boolean;
  /** Friends who get your share below the quality picked, kept lowered by the browser for 20 s or more. */
  shareStrain: ShareStrainView | null;
  /** Oldest first. Replaced by the room's history on every (re)join. */
  chat: ChatEntry[];
  unread: number;
  /** Every member id this tab has had in the room, so entries from before a reconnect stay "yours". */
  ownIds: ReadonlySet<MemberId>;
  transfers: TransfersView;
  board: BoardView;
}

export interface BoardView extends BoardContent {
  canClear: boolean;
  clearGeneration: number;
  /** A friend changed the board while it was out of sight. */
  unseen: boolean;
  pending: boolean;
  /** Any queued local edit not yet acknowledged by the server. */
  unsent: boolean;
  refusedNotes: Board["refusedNotes"];
  refusedItems: Board["refusedItems"];
  refusedVotes: Board["refusedVotes"];
  uncertainVotes: Board["uncertainVotes"];
  notice: string | null;
}

export interface ShareStrainView {
  names: string[];
  /** Every viewer is affected, not just some. */
  everyone: boolean;
  reason: StrainReason;
  /** The lighter presets to offer, nearest first; none at the lightest. */
  lower: PresetId[];
}

interface Remote {
  info: MemberInfo;
  /** Null: in the room, but the link closed while we were offline; `joined` builds a new one. */
  link: PeerLink | null;
  /** Left signaling without pressing Leave. Their link stays up until they're back or the grace runs out. */
  away: boolean;
  /** When we added them, from `stamps`. A namesake who arrived after a seat was lost may be its owner back (isGhost). */
  arrived: number;
  /** When they went away or their link stopped connecting, whichever came first; null while they're here and it works. */
  lostAt: number | null;
  streams: Map<string, MediaStream>;
  volume: number;
  shareVolume: number;
  /** Streams known to carry a share. Kept until the stream ends, so a stopped share's last audio keeps its volume. */
  shareStreams: Set<string>;
  meter: { streamId: string; meter: Meter } | null;
}

/** One friend's share sound as changed by a switch, so a failed switch can put it back. */
interface ShareAudioChange {
  link: PeerLink;
  s: LinkSenders;
  t: RTCRtpTransceiver;
  added: boolean;
}

interface LinkSenders {
  mic: RTCRtpTransceiver | null;
  screen: RTCRtpTransceiver[];
  screenAudio: RTCRtpTransceiver | null;
}

/** Strain rounds (2 s) a friend's link may be down and keep their history. */
const STRAIN_BLIP_ROUNDS = 2;
/** How long the polite side waits for the other side's first offer before offering itself. */
const FIRST_OFFER_WAIT_MS = 1500;
/** A friend whose connection blips leaves and comes straight back; wait this long before chiming "left". */
const LEAVE_CUE_DELAY_MS = 3000;
const CHAT_CUE_GAP_MS = 1500;
/** A draw channel that closed on its own is opened again after this long, backing off if it keeps failing. */
const DRAW_REOPEN_MS = 250;
const DRAW_REOPEN_MAX_MS = 5000;
const DRAW_REOPEN_RESET_MS = 15_000;
/** Pings on our share make at most one tone this often. */
const PING_CUE_GAP_MS = 1000;
/**
 * A friend who left and isn't back within this long has taken their files with them, and an away
 * friend's seat goes. They can come back under their id until the server's resume grace ends, and
 * our clock starts after theirs (their `member-left` takes a moment to reach us), so this outlasts
 * the grace by a margin: a rejoin just inside it must not find their seat dropped and files failed.
 */
const MEMBER_GONE_MS = RESUME_GRACE_MS + 5_000;
/** Retry a failed credentials fetch after this long; a reconnect also refetches. */
const ICE_RETRY_MS = 60_000;
const ICE_MIN_REFRESH_MS = 10_000;
/** setTimeout's ceiling. */
const MAX_TIMER_MS = 2_147_000_000;
/** Socket drops in a row before asking whether the room still exists. */
const DROPS_BEFORE_PROBE = 2;
/** Live entries kept in the tab; the server's history is shorter. */
const MAX_CHAT_ENTRIES = 500;

export interface CallOptions {
  relayOnly: boolean;
}

export class Call {
  private readonly sig: Signaling;
  private readonly audio = new AudioEngine(() => { if (!this.closed) this.emit(); });
  private readonly sampler = new StatsSampler();
  private readonly remotes = new Map<MemberId, Remote>();
  private readonly senders = new Map<PeerLink, LinkSenders>();
  private readonly drawReopen = new Map<PeerLink, { delay: number; at: number }>();
  private readonly listeners = new Set<(v: CallView) => void>();
  private iceServers: RTCIceServer[] = [];
  /** Refetches TURN credentials before they expire: a relay allocation is cut soon after its credentials do. */
  private iceTimer: ReturnType<typeof setTimeout> | null = null;
  /** This call has had relay credentials, so an answer without them is a failure to retry. */
  private hadTurn = false;
  /** When the relay credentials in `iceServers` expire (0: unknown or none). */
  private iceExpiresAt = 0;
  /** In the room on signaling: from `joined` until the socket drops. Signals sent while offline would be lost. */
  private online = false;
  /** Orders friends' arrivals and losses (Remote.arrived, Remote.lostAt). */
  private stamps = 0;
  private resume: string | null;
  private voice: Voice | null = null;
  /** The voice as sent (`voice.stream`). */
  private mic: MediaStream | null = null;
  private noiseFilter = savedNoiseFilter();
  private readonly cues = new Cues(this.audio);
  private roomSounds = savedRoomSounds();
  /**
   * Names whose "left" cue waits to see whether they come straight back. Names aren't unique, so
   * one Alex leaving as another arrives swallows both tones; that's rare and harmless.
   */
  private readonly leaving = new Map<string, ReturnType<typeof setTimeout>>();
  private lastChatCue = 0;
  private lastPingCue = 0;
  /** Friends who left moments ago: their files fail when this fires, unless they come back first. */
  private readonly goneTimers = new Map<MemberId, ReturnType<typeof setTimeout>>();
  /** Each credentials fetch; a newer one makes an older one's result moot. */
  private iceFetch = 0;
  private drops = 0;
  /** Set by leave(), so a mic or screen that finishes opening afterwards is stopped, not adopted. */
  private closed = false;
  private presetQueue: Promise<unknown> = Promise.resolve();
  private shareAudioQueue: Promise<unknown> = Promise.resolve();
  /** The mic's state when deafen was turned on, restored when it's turned off. */
  private mutedBeforeDeafen = false;
  /** Mic switches run one at a time, in the order picked, so the last pick is the one that stays. */
  private micQueue: Promise<unknown> = Promise.resolve();
  private micMeter: Meter | null = null;
  /** Hears your mic even while you're muted, only to notice you talking on mute. */
  private talkMeter: Meter | null = null;
  private readonly mutedTalk = new MutedTalk();
  private talkTimer: ReturnType<typeof setInterval> | null = null;
  private talkHide: ReturnType<typeof setTimeout> | null = null;
  /** The nudge already showed during this mute. */
  private talkNudged = false;
  private mutedTalking = false;
  /** When recent unplug recoveries succeeded. */
  private micRecoveries: number[] = [];
  private screen: MediaStream | null = null;
  private readonly strain = new ShareStrain<RTCRtpTransceiver>();
  private strainTimer: ReturnType<typeof setInterval> | null = null;
  private shareStrain: ShareStrainView | null = null;
  /** Bumped whenever the check starts over or stops. */
  private strainGen = 0;
  /** The generation of the sample reading stats right now, if any. */
  private strainBusy: number | null = null;
  /** Rounds in a row each screen sender's link has been down. */
  private readonly strainOffline = new WeakMap<RTCRtpTransceiver, number>();
  private browserAudio: MediaStreamTrack | null = null;
  private audioSource = savedAudioSource();
  private speakerId = "";
  /** The user picked a device by name; never move the call off it. */
  private speakerChosen = false;
  /** The call was moved off a replayer automatically (see avoidReplayer). */
  private speakerMoved = false;
  private replayerNoticed = false;
  private noDisplayAudio = false;
  private callInDisplayAudio = false;
  private audioRevision = 0;
  private state: MemberState = { muted: false, hasMic: false, share: null, watching: null };
  private micDeviceId: string | null = null;
  private phase: Phase = "idle";
  private selfId: MemberId | null = null;
  private hostId: MemberId | null = null;
  private locked = false;
  private name = "";
  private readonly pendingRemovals = new Map<MemberId, { name: string; resolve: (toast: string | null) => void }>();
  private noticeText: string | null = null;
  private noticeSeq = 0;
  /** Every `this.notice = …` goes through here, so a notice raised again gets a new number. */
  private get notice(): string | null { return this.noticeText; }
  private set notice(text: string | null) {
    this.noticeText = text;
    if (text) this.noticeSeq++;
  }
  private chat: ChatEntry[] = [];
  /** Highest seq this session's room has sent. Kept file cards can carry seqs from an earlier room. */
  private lastSeq = 0;
  private pendingChat: { body: ChatBody; sender: MemberId | null; afterSeq: number; timer: ReturnType<typeof setTimeout>; resolve: (ok: boolean) => void }[] = [];
  private unread = 0;
  private chatOpen = false;
  private readonly ownIds = new Set<MemberId>();
  /** Mirrors the server's chat limit so a refused message stays in the composer. */
  private readonly chatBucket = new TokenBucket(9, 1100);
  private readonly previewFetched = new Set<string>();
  private readonly transfers = new FileTransfers({
    open: (member, label) => this.remotes.get(member)?.link?.openChannel(label) ?? null,
    maxMessageSize: (member) => this.remotes.get(member)?.link?.maxMessageSize ?? 0,
    changed: () => this.emit(),
  });
  /** The shared checklist and notes. The UI edits it directly; changes come back through the view. */
  readonly board = new Board({
    send: (message) => this.sig.send(message),
    name: () => this.name,
    voter: () => this.voterKey,
    host: () => this.selfId !== null && this.selfId === this.hostId,
    notice: (message) => {
      this.notice = message;
      this.boardNoticeSeq = this.noticeSeq;
      this.emit();
    },
    changed: (remote) => {
      if (remote && (!this.boardOpen || globalThis.document?.hidden)) this.boardUnseen = true;
      this.emit();
    },
  });
  /** Kept by the browser, so this person's tabs and reloads cast one ballot per vote. */
  private readonly voterSecret = readVoterSecret();
  private readonly voterKey: string;
  private boardOpen = false;
  private boardUnseen = false;
  private boardCanClear = false;
  private boardNoticeSeq = -1;
  /** Pointers, pings and ink over shared screens. Changes reach `draw.subscribe`, not the view. */
  readonly draw = new Draw({
    selfId: () => this.selfId,
    reopen: (id) => this.reopenDraw(id),
    maxMessageSize: (id) => this.remotes.get(id)?.link?.maxMessageSize ?? 0,
  });
  /** Our own share's marks on our real desktop, and our pen there, through Streamroom Glass when it's turned on. */
  readonly glass = new Glass({
    draw: this.draw,
    names: () => {
      const names = new Map([...this.remotes.values()].map((r) => [r.info.id, r.info.name]));
      if (this.selfId) names.set(this.selfId, this.name);
      return names;
    },
  });
  view: CallView;

  constructor(
    readonly roomId: RoomId,
    private readonly options: CallOptions,
  ) {
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    this.sig = new Signaling(`${scheme}//${location.host}/ws?room=${roomId}`, {
      open: () => void this.onOpen(),
      message: (msg) => this.onMessage(msg),
      drop: () => {
        if (this.pendingRemovals.size > 0) {
          this.notice = [...this.pendingRemovals.values()].map(({ name }) => removalDropped(name)).join(" ");
          this.cancelRemovals();
        }
        if (this.phase === "in-call") this.setPhase("reconnecting");
        this.online = false;
        this.board.offline();
        if (++this.drops >= DROPS_BEFORE_PROBE) void this.probeRoom();
      },
    });
    this.resume = readResume(roomId);
    this.voterKey = voterKey(roomId, this.voterSecret);
    // A friend pings our screen: we're usually in the shared app, not this tab, so a tone says so.
    this.draw.onEvent((e) => {
      if (e.k !== "mark" || e.msg.t !== "ping" || e.author === this.selfId || e.msg.s !== this.selfId || !this.screen) return;
      if (Date.now() - this.lastPingCue <= PING_CUE_GAP_MS) return;
      this.lastPingCue = Date.now();
      this.cue("ping");
    });
    const speaker = savedSpeaker();
    this.speakerChosen = speaker !== "";
    // A saved device that's gone (unplugged headset) leaves the call on the system default.
    if (speaker) void this.audio.setSink(speaker).then(() => { this.speakerId = speaker; this.emit(); }, () => undefined);
    this.view = this.buildView();
  }

  // ---------------------------------------------------------------------------
  // Subscription

  subscribe(fn: (v: CallView) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    this.view = this.buildView();
    // Who shares which stream decides whose ink shows where; Glass snapshots our share's ink, so it goes second.
    this.draw.sync(this.selfId, this.state.share?.streamId ?? null, new Map([...this.remotes.values()].map((r) => [r.info.id, r.info.state.share?.streamId ?? null])));
    this.glass.update(this.state.share ? this.screen : null, this.selfId);
    for (const fn of this.listeners) fn(this.view);
  }

  private setPhase(phase: Phase): void {
    this.phase = phase;
    this.emit();
  }

  private buildView(): CallView {
    return {
      phase: this.phase,
      roomId: this.roomId,
      selfId: this.selfId,
      name: this.name,
      isHost: this.selfId !== null && this.selfId === this.hostId,
      hostId: this.hostId,
      locked: this.locked,
      self: this.state,
      micDeviceId: this.micDeviceId,
      noiseFilter: this.noiseFilter,
      canFilterNoise: this.voice?.canFilter ?? false,
      roomSounds: this.roomSounds,
      speakerId: this.speakerId,
      localScreen: this.screen,
      audioSource: this.audioSource,
      noDisplayAudio: this.noDisplayAudio,
      callInDisplayAudio: this.callInDisplayAudio,
      relayOnly: this.options.relayOnly,
      notice: this.notice,
      noticeSeq: this.noticeSeq,
      mutedTalking: this.mutedTalking,
      audioBlocked: this.audio.isBlocked,
      shareStrain: this.shareStrain,
      chat: this.chat,
      unread: this.unread,
      ownIds: this.ownIds,
      transfers: this.transfers.view(),
      board: {
        ...this.board.content,
        canClear: this.boardCanClear,
        clearGeneration: this.board.clearGeneration,
        unseen: this.boardUnseen,
        pending: this.board.pending,
        unsent: this.board.unsent,
        refusedNotes: this.board.refusedNotes,
        refusedItems: this.board.refusedItems,
        refusedVotes: this.board.refusedVotes,
        uncertainVotes: this.board.uncertainVotes,
        notice: this.boardNoticeSeq === this.noticeSeq ? this.notice : null,
      },
      members: [...this.remotes.values()].map((r) => ({
        id: r.info.id,
        name: r.info.name,
        state: r.info.state,
        connection: r.link?.state ?? "new",
        away: r.away,
        volume: r.volume,
        shareVolume: r.shareVolume,
        screen: r.info.state.share ? (r.streams.get(r.info.state.share.streamId) ?? null) : null,
      })),
    };
  }

  // ---------------------------------------------------------------------------
  // Lifecycle

  /** From a tap: play the friends' sound the browser held back. */
  hearCall(): void {
    this.audio.unblock();
  }

  /** Must be called from a user gesture (the Join button) so audio playback is allowed. */
  join(name: string, mic: MediaStream | null, micDeviceId: string | null): void {
    this.name = name;
    this.audio.resume();
    this.setVoice(mic ? new Voice(mic) : null);
    this.micDeviceId = micDeviceId;
    this.state = { ...this.state, hasMic: mic !== null };
    this.cues.prepare();
    this.setPhase("connecting");
    this.sig.connect();
    navigator.mediaDevices.addEventListener("devicechange", this.onDeviceChange);
    void this.avoidReplayer();
  }

  leave(): void {
    this.closed = true;
    this.online = false;
    if (this.iceTimer) clearTimeout(this.iceTimer);
    this.iceTimer = null;
    // A clean leave gives the seat up, so a reload shouldn't claim one.
    clearResume(this.roomId);
    this.clearLeaving();
    for (const timer of this.goneTimers.values()) clearTimeout(timer);
    this.goneTimers.clear();
    navigator.mediaDevices.removeEventListener("devicechange", this.onDeviceChange);
    this.sig.close();
    this.cancelRemovals();
    for (const pending of [...this.pendingChat]) this.settleChat(pending, true);
    for (const id of [...this.remotes.keys()]) this.dropRemote(id);
    this.transfers.close();
    this.draw.close();
    this.board.close();
    this.stopShare();
    this.setVoice(null);
    this.audio.close();
    this.setPhase("left");
  }

  /** Reconnecting to a room that's gone would retry forever; say so instead. */
  private async probeRoom(): Promise<void> {
    let status = 0;
    try { status = (await fetch(`/api/rooms/${this.roomId}`, { cache: "no-store" })).status; } catch { return; }
    if (status !== 404 || this.phase === "left" || this.phase === "gone") return;
    this.leave();
    this.setPhase("gone");
  }

  private async onOpen(): Promise<void> {
    this.drops = 0;
    if (!(await this.loadIceServers())) console.warn("could not load ICE servers; using what this tab had");
    // A live tab asks to keep its member id; a fresh page (no selfId yet) never does.
    this.sig.send({ t: "join", room: this.roomId, name: this.name, resume: this.resume, state: this.state, boardWriter: this.board.writerId, voter: this.voterSecret, boardVersion: BOARD_PROTOCOL_VERSION, boardClear: true, ...(this.selfId !== null ? { keep: true as const } : {}) });
  }

  /**
   * Fetch ICE servers and schedule the next fetch at three quarters of the credentials' lifetime.
   * Live links take the new set too, so a later ICE restart or a friend joining late doesn't use
   * expired credentials. Returns false when the fetch failed.
   */
  private async loadIceServers(): Promise<boolean> {
    if (this.closed) return false;
    const fetchId = ++this.iceFetch;
    if (this.iceTimer) clearTimeout(this.iceTimer);
    this.iceTimer = null;
    const retry = () => { if (!this.closed && fetchId === this.iceFetch) this.iceTimer = setTimeout(() => void this.loadIceServers(), ICE_RETRY_MS); };
    let servers: RTCIceServer[];
    let ttlSeconds: unknown;
    try {
      const res = await fetch(`/api/ice?room=${this.roomId}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`ICE servers: HTTP ${res.status}`);
      const body = (await res.json()) as { iceServers?: unknown; ttlSeconds?: unknown };
      if (!Array.isArray(body.iceServers)) throw new Error("ICE servers: bad response");
      servers = body.iceServers as RTCIceServer[];
      ttlSeconds = body.ttlSeconds;
    } catch (err) {
      console.warn(err);
      retry();
      return false;
    }
    if (this.closed || fetchId !== this.iceFetch) return true;
    // The Worker answers a failed credentials request with STUN alone. While the relay credentials
    // we have are still good, keep them and ask again later; once they've expired, take what came
    // and keep asking until relay credentials come back.
    if (this.hadTurn && !hasTurn(servers)) {
      retry();
      if (Date.now() < this.iceExpiresAt) return false;
    }
    if (hasTurn(servers)) this.hadTurn = true;
    this.iceServers = servers;
    this.iceExpiresAt = typeof ttlSeconds === "number" && ttlSeconds > 0 ? Date.now() + ttlSeconds * 1000 : 0;
    for (const remote of this.remotes.values()) remote.link?.setIceServers(servers);
    if (typeof ttlSeconds === "number" && ttlSeconds > 0) {
      this.iceTimer = setTimeout(() => void this.loadIceServers(), Math.min(MAX_TIMER_MS, Math.max(ICE_MIN_REFRESH_MS, ttlSeconds * 750)));
    }
    return true;
  }

  private onMessage(msg: ServerMessage): void {
    switch (msg.t) {
      case "joined": {
        // Requests from before a rejoin got no answer, and may name seats that are gone.
        this.cancelRemovals();
        const rejoining = this.selfId !== null;
        const sameId = rejoining && msg.you === this.selfId;
        // A rejoin under a new member id: nobody can request the old file cards any more. With the
        // same id (kept across a drop), friends' cards still point here, so keep offering them.
        if (rejoining && !sameId) this.transfers.unshareAll();
        this.ownIds.add(msg.you);
        this.selfId = msg.you;
        this.resume = msg.resume;
        writeResume(this.roomId, msg.resume);
        this.hostId = msg.room.hostId;
        this.locked = msg.room.locked;
        // Anyone who blipped while we were away is in the member list or not; no tones either way.
        this.clearLeaving();
        this.online = true;
        const members = msg.room.members.filter((m) => m.id !== msg.you);
        if (sameId) {
          // Friends' links to our id carried on through the drop: keep them, and build only what's missing.
          const here = new Set(members.map((m) => m.id));
          for (const remote of [...this.remotes.values()]) {
            if (here.has(remote.info.id)) continue;
            // Not in the room right now: they may be mid-blip themselves.
            if (remote.link?.alive) this.markAway(remote);
            else this.dropRemote(remote.info.id);
          }
          // Friends we hold are back before anyone new is weighed as one of them returning.
          for (const m of members) {
            const remote = this.remotes.get(m.id);
            if (remote) this.returned(remote, m);
          }
          for (const m of members) {
            if (this.remotes.has(m.id)) continue;
            this.addRemote(m);
            this.dropGhost(m.name);
          }
        } else {
          // A new id: friends know us as someone new, so every connection starts over.
          for (const id of [...this.remotes.keys()]) this.dropRemote(id);
          for (const m of members) this.addRemote(m);
        }
        // A mute or share changed while the join was on its way isn't in the state it carried.
        if (rejoining) this.sig.send({ t: "state", state: this.state });
        // A sender missing from the room we came back to may be mid-blip themselves: give them the
        // same grace as any friend who drops, keeping a deadline that's already running.
        for (const id of this.transfers.absentSenders(new Set(this.remotes.keys()))) if (!this.goneTimers.has(id)) this.startGoneTimer(id);
        const history = (Array.isArray(msg.chat) ? msg.chat : []).flatMap((e) => validEntry(e) ?? []);
        const unmatched = [...history];
        for (const pending of [...this.pendingChat]) {
          const index = unmatched.findIndex((entry) => entry.from === pending.sender && entry.seq > pending.afterSeq && JSON.stringify(entry.body) === JSON.stringify(pending.body));
          this.settleChat(pending, index !== -1);
          if (index !== -1) unmatched.splice(index, 1);
        }
        const fromOthers = history.filter((e) => !this.ownIds.has(e.from)).length;
        // Messages sent while we were away. The key has the server's timestamp, so a room that emptied
        // and restarted its seqs can't pass for entries we already have.
        const key = (e: ChatEntry) => `${e.from}/${e.seq}/${e.at}`;
        const known = new Set(this.chat.map(key));
        const arrived = history.filter((e) => !this.ownIds.has(e.from) && !known.has(key(e))).length;
        const seen = this.chatOpen && !globalThis.document?.hidden;
        this.unread = seen ? 0 : this.chat.length === 0 ? fromOthers : Math.min(this.unread, fromOthers - arrived) + arrived;
        this.chat = this.keepDownloads(history);
        this.lastSeq = history.at(-1)?.seq ?? 0;
        for (const entry of history) this.fetchPreview(entry);
        // Older servers have no board: it stays empty, and edits stay on this tab.
        this.boardCanClear = typeof msg.boardCleared === "number";
        if (typeof msg.board === "string" && typeof msg.boardEpoch === "string" && typeof msg.boardGeneration === "number") {
          if (this.board.joined(msg.boardEpoch, {
            board: msg.board, generation: msg.boardGeneration, settled: msg.boardSettled,
            splitStaging: msg.boardSplitStaging === true,
            ...(typeof msg.boardCleared === "number" ? { cleared: msg.boardCleared } : {}),
            ...(typeof msg.boardBallotRev === "number" ? { ballotRev: msg.boardBallotRev } : {}),
          })) this.boardUnseen = false;
        }
        this.phase = "in-call";
        if (rejoining && arrived > 0 && !seen) this.chatCue();
        this.emit();
        return;
      }
      case "member-joined": {
        const known = this.remotes.get(msg.member.id);
        // Back from a blip under the same id, usually with the link still up: no chime.
        if (known) this.returned(known, msg.member);
        else {
          this.addRemote(msg.member);
          // Back within moments after a blip, or after their page died: neither chime.
          const ghost = this.dropGhost(msg.member.name);
          const back = this.leaving.get(msg.member.name);
          if (back) { clearTimeout(back); this.leaving.delete(msg.member.name); }
          else if (!ghost) this.cue("join");
        }
        this.emit();
        return;
      }
      case "member-left": {
        const remote = this.remotes.get(msg.id);
        if (!msg.gone && remote?.link?.alive) {
          // Their signaling dropped, but the link still carries their voice, screen, marks and files.
          this.markAway(remote);
          this.emit();
          return;
        }
        // No tone for a seat its friend is already back from as someone new.
        const name = remote && !this.isGhost(remote) ? remote.info.name : undefined;
        this.dropRemote(msg.id);
        // Downloads from them pause (dropRemote). They fail at once if the friend pressed Leave, and
        // otherwise only if they stay away.
        const id = msg.id;
        clearTimeout(this.goneTimers.get(id));
        this.goneTimers.delete(id);
        if (msg.gone) {
          this.transfers.memberGone(id);
          const removal = this.pendingRemovals.get(id);
          if (removal) {
            this.pendingRemovals.delete(id);
            removal.resolve(`${removal.name} was removed.`);
          }
        } else this.startGoneTimer(id);
        if (name !== undefined) this.leaveCue(name);
        this.emit();
        return;
      }
      case "member-state": {
        const r = this.remotes.get(msg.id);
        if (r) {
          r.info = { ...r.info, state: msg.state };
          this.updateScreenVideo(r);
          if (msg.state.share) r.shareStreams.add(msg.state.share.streamId);
          // The share's stream id can arrive after its audio track.
          this.applyVolumes(r);
        }
        this.emit();
        return;
      }
      case "room":
        // Host moved on (the original came back): our removal requests will be refused.
        if (msg.hostId !== this.selfId) this.cancelRemovals();
        this.hostId = msg.hostId;
        this.locked = msg.locked;
        this.emit();
        return;
      case "signal": {
        const remote = this.remotes.get(msg.from);
        if (!remote?.link) return;
        if (remote.link.fromNewConnection(msg.data)) {
          // The friend built a new connection, so ours to their old one is dead: start over. An answer
          // from it is to our old link's offer, and the new link would never connect on it.
          this.replaceLink(remote);
          if (msg.data.description?.type === "answer") return;
        }
        remote.link.receive(msg.data);
        return;
      }
      case "chat": {
        const entry = validEntry(msg.entry);
        if (!entry) return;
        this.chat = this.keepDownloads([...this.chat, entry]);
        this.lastSeq = Math.max(this.lastSeq, entry.seq);
        this.fetchPreview(entry);
        if (entry.from === this.selfId) {
          const pending = this.pendingChat.find((p) => p.sender === entry.from && entry.seq > p.afterSeq && JSON.stringify(p.body) === JSON.stringify(entry.body));
          if (pending) this.settleChat(pending, true);
        }
        // Unseen: the panel is closed, or the whole tab is hidden behind a game.
        if (!this.ownIds.has(entry.from) && (!this.chatOpen || globalThis.document?.hidden)) {
          this.unread++;
          this.chatCue();
        }
        this.emit();
        return;
      }
      case "board":
        this.board.receive(msg.update);
        return;
      case "board-snapshot":
        this.board.receiveSnapshot(msg);
        return;
      case "board-reply":
        this.board.reply(msg);
        return;
      case "error": {
        // not_host answers a lock or removal request. Host action errors don't settle chat sends.
        if (msg.code === "not_host") this.cancelRemovals();
        else if (msg.code !== "board_clear_failed" && this.pendingChat[0]) this.settleChat(this.pendingChat[0], false);
        if (msg.code === "full" || msg.code === "locked") {
          // "Try again" reloads the page, which comes back as a new arrival anyway (its files go with
          // the old page), so drop the token and don't let the lobby promise a held seat. The server
          // still keeps the departure for its grace, for a client that retries in place. Links kept
          // from before the drop, the mic and any share all stop: we're not in this call any more.
          this.leave();
          this.setPhase(msg.code);
        } else if (msg.code === "slow_down") {
          this.notice = "You're sending messages too fast. Wait a moment and try again.";
          this.emit();
        } else {
          this.notice = msg.message;
          this.emit();
        }
        return;
      }
      case "removed":
        // The host took us out: no reconnect, and no resume token for a reload to claim a seat with.
        this.leave();
        this.setPhase("removed");
        return;
      case "pong":
        return;
    }
  }

  // ---------------------------------------------------------------------------
  // Peers

  private addRemote(info: MemberInfo): void {
    // Here again, by `member-joined` or in our own `joined`: downloads from them carry on.
    clearTimeout(this.goneTimers.get(info.id));
    this.goneTimers.delete(info.id);
    const saved = savedVolumes(info.name);
    const remote: Remote = { info, link: null, away: false, arrived: ++this.stamps, lostAt: null, streams: new Map(), volume: saved.voice, shareVolume: saved.share, shareStreams: new Set(info.state.share ? [info.state.share.streamId] : []), meter: null };
    this.remotes.set(info.id, remote);
    this.connect(remote);
  }

  /** A new link to a friend we hold, with our media attached. */
  private connect(remote: Remote): void {
    const id = remote.info.id;
    const link: PeerLink = new PeerLink(
      id,
      this.selfId! > id,
      { iceServers: this.iceServers, iceTransportPolicy: this.options.relayOnly ? "relay" : "all", bundlePolicy: "max-bundle" },
      {
        signal: (data) => this.sendSignal(id, link, data),
        track: (track, streams) => this.onRemoteTrack(remote, track, streams),
        channel: (dc) => (dc.label === DRAW_LABEL ? this.draw.channel(id, dc) : this.transfers.channel(id, dc)),
        change: () => {
          if (remote.link === link) {
            if (link.state === "connected" && !remote.away) remote.lostAt = null;
            else if (link.state === "disconnected" || link.state === "failed") remote.lostAt ??= ++this.stamps;
            if (remote.away) this.dropGhost(remote.info.name);
          }
          this.emit();
        },
        lost: () => this.linkLost(remote),
      },
    );
    remote.link = link;
    // Like "ctl", the impolite side opens it; the other side gets it through `channel`.
    if (!link.polite) {
      const dc = link.openChannel(DRAW_LABEL);
      if (dc) this.draw.channel(id, dc);
    }
    const senders: LinkSenders = { mic: null, screen: [], screenAudio: null };
    this.senders.set(link, senders);
    const attach = () => {
      if (this.senders.get(link) !== senders) return; // dropped meanwhile
      if (this.mic && !senders.mic) senders.mic = this.sendMic(link, this.mic);
      if (this.screen && this.state.share && senders.screen.length === 0) {
        senders.screen = this.sendScreen(link, this.screen, sharePreset(this.state.share), this.watchesMyShare(remote));
        senders.screenAudio = senders.screen.find((t) => t.sender.track?.kind === "audio") ?? null;
      }
    };
    // Only the impolite side offers first; see PeerLink.firstRemoteDescription.
    if (link.polite) void link.firstRemoteDescription(FIRST_OFFER_WAIT_MS).then(attach);
    else attach();
  }

  /**
   * The draw channel to a friend closed while the link may still be up (a snapshot that couldn't be
   * sent closes it). Like at the start, the impolite side opens the new one, with bounded backoff.
   */
  private reopenDraw(id: MemberId): void {
    const remote = this.remotes.get(id);
    const link = remote?.link;
    if (!remote || !link || link.polite) return;
    const now = Date.now();
    const prev = this.drawReopen.get(link);
    const delay = prev && now - prev.at < DRAW_REOPEN_RESET_MS ? Math.min(DRAW_REOPEN_MAX_MS, prev.delay * 2) : DRAW_REOPEN_MS;
    this.drawReopen.set(link, { delay, at: now });
    setTimeout(() => {
      if (remote.link !== link || !link.alive || this.draw.has(id)) return;
      const dc = link.openChannel(DRAW_LABEL);
      if (dc) this.draw.channel(id, dc);
    }, delay);
  }

  private dropRemote(id: MemberId): void {
    const remote = this.remotes.get(id);
    if (!remote) return;
    this.closeLink(remote);
    this.remotes.delete(id);
  }

  /** Close a friend's link and everything that came over it. */
  private closeLink(remote: Remote): void {
    const id = remote.info.id;
    if (remote.link) {
      this.senders.delete(remote.link);
      this.drawReopen.delete(remote.link);
      remote.link.close();
      remote.link = null;
      this.transfers.linkClosed(id);
      this.draw.linkClosed(id);
    }
    remote.meter?.meter.dispose();
    remote.meter = null;
    remote.streams.clear();
    this.audio.stop(`${id}/`);
  }

  private replaceLink(remote: Remote): void {
    this.closeLink(remote);
    this.connect(remote);
  }

  /**
   * Only the current link to a friend in the room, while we're in it: a signal sent while either end
   * is off signaling is lost, and one from a replaced link must not reach the friend's current one.
   * The session is read now, so one refreshed by the friend's return is used.
   */
  private sendSignal(id: MemberId, link: PeerLink, data: SignalData): void {
    const remote = this.remotes.get(id);
    if (!this.online || !remote || remote.away || remote.link !== link) return;
    const session = remote.info.session;
    this.sig.send({ t: "signal", to: id, data, ...(session ? { session } : {}) });
  }

  /** The other end closed or replaced its connection. Only an open link reports it, and every replaced link is closed. */
  private linkLost(remote: Remote): void {
    if (remote.away) {
      // Gone for real; their downloads keep the rest of the grace (the gone timer). Silently, if
      // they're already back under a new id.
      const ghost = this.isGhost(remote);
      this.dropRemote(remote.info.id);
      this.forgetRemoval(remote.info.id);
      if (!ghost) this.leaveCue(remote.info.name);
    } else if (this.online) this.replaceLink(remote);
    // Offline: our `joined` builds the new link.
    else this.closeLink(remote);
    this.emit();
  }

  private markAway(remote: Remote): void {
    remote.away = true;
    remote.lostAt ??= ++this.stamps;
    if (!this.goneTimers.has(remote.info.id)) this.startGoneTimer(remote.info.id);
  }

  /**
   * A friend whose page died or froze and who came back as someone new (a fresh browser has no
   * token, so the server can't say the old id is gone) leaves a seat with their name behind: away,
   * or still in the room on a socket the server hasn't given up on yet. A namesake who arrived after
   * that seat was lost is them; names aren't unique, so one who was here before never counts. That's
   * their return, so neither a join tone for the new seat nor a leave tone for the old one.
   */
  private isGhost(remote: Remote): boolean {
    const lostAt = remote.lostAt;
    return lostAt !== null && [...this.remotes.values()].some((r) => r.info.name === remote.info.name && r.lostAt === null && r.arrived > lostAt);
  }

  /**
   * Drop the away ghosts named `name` whose link isn't connected. One still in the room stays until
   * its `member-left`: it may be another friend with that name whose link heals. True when there is
   * a ghost of that name, dropped or not.
   */
  private dropGhost(name: string): boolean {
    const ghosts = [...this.remotes.values()].filter((r) => r.info.name === name && this.isGhost(r));
    for (const r of ghosts) if (r.away && !(r.link?.alive && r.link.state === "connected")) this.dropRemote(r.info.id);
    return ghosts.length > 0;
  }

  /** A friend we still hold is in the room again, by their `member-joined` or our own `joined`. */
  private returned(remote: Remote, info: MemberInfo): void {
    clearTimeout(this.goneTimers.get(info.id));
    this.goneTimers.delete(info.id);
    remote.info = info;
    this.updateScreenVideo(remote);
    remote.away = false;
    remote.lostAt = null;
    if (info.state.share) remote.shareStreams.add(info.state.share.streamId);
    this.applyVolumes(remote);
    // A link that isn't carrying data may be one the friend already gave up on: start over.
    if (remote.link?.alive) remote.link.resendOffer();
    else this.replaceLink(remote);
  }

  private onRemoteTrack(remote: Remote, track: MediaStreamTrack, streams: readonly MediaStream[]): void {
    const stream = streams[0] ?? new MediaStream([track]);
    remote.streams.set(stream.id, stream);
    if (track.kind === "audio") this.audio.play(`${remote.info.id}/${stream.id}`, stream, this.volumeFor(remote, stream.id));
    const cleanup = () => {
      // A link closed since: its streams went with it.
      if (remote.streams.get(stream.id) !== stream) return;
      if (stream.getTracks().some((t) => t.readyState === "live")) return this.emit();
      remote.streams.delete(stream.id);
      remote.shareStreams.delete(stream.id);
      this.audio.stop(`${remote.info.id}/${stream.id}`);
      if (remote.meter?.streamId === stream.id) {
        remote.meter.meter.dispose();
        remote.meter = null;
      }
      this.emit();
    };
    track.addEventListener("ended", cleanup);
    stream.addEventListener("removetrack", cleanup);
    this.emit();
  }

  private sendMic(link: PeerLink, mic: MediaStream): RTCRtpTransceiver | null {
    const track = mic.getAudioTracks()[0];
    return track ? link.addTrack(track, mic, { maxBitrate: AUDIO_MAX_BITRATE }) : null;
  }

  private sendScreen(link: PeerLink, screen: MediaStream, presetId: PresetId, watched: boolean): RTCRtpTransceiver[] {
    return screen.getTracks().map((track) =>
      track.kind === "video"
        ? link.addTrack(track, screen, screenVideoOptions(presetId, watched))
        : link.addTrack(track, screen, { maxBitrate: AUDIO_MAX_BITRATE }),
    );
  }

  /**
   * A friend gets our screen's picture only while our share is on their stage. Its sound goes to
   * everyone: music from one friend can play under another's shared code. Older clients don't say
   * what they watch, so they get every share.
   */
  private watchesMyShare(remote: Remote): boolean {
    const watching = remote.info.state.watching;
    return watching === undefined || watching === this.state.share?.streamId;
  }

  /** Pause or resume our screen's picture to a friend who changed what they watch, without renegotiating. */
  private updateScreenVideo(remote: Remote): void {
    const link = remote.link;
    const s = link && this.senders.get(link);
    if (!s || !this.state.share) return;
    const options = screenVideoOptions(sharePreset(this.state.share), this.watchesMyShare(remote));
    for (const t of s.screen) if (t !== s.screenAudio) link.setSendOptions(t, options);
  }

  /** The share on this tab's stage, by stream id: null for none or our own. */
  setWatching(streamId: string | null): void {
    if (this.state.watching === streamId) return;
    this.state = { ...this.state, watching: streamId };
    this.broadcastState();
  }

  // ---------------------------------------------------------------------------
  // Local media actions

  private setVoice(voice: Voice | null): void {
    if (this.voice !== voice) this.voice?.dispose();
    this.micMeter?.dispose();
    this.micMeter = null;
    this.talkMeter?.dispose();
    this.talkMeter = null;
    this.voice = voice;
    this.mic = voice?.stream ?? null;
    if (!voice) return this.watchMutedTalk();
    for (const t of voice.stream.getAudioTracks()) t.enabled = !this.state.muted;
    // Metered after the filter, so a click doesn't light the speaking ring either.
    if (voice.stream.getAudioTracks().length > 0) this.micMeter = this.audio.meter(voice.stream);
    if (voice.monitor.getAudioTracks().length > 0) this.talkMeter = this.audio.meter(voice.monitor);
    voice.watchEnded(() => this.micEnded(voice));
    this.applyNoiseFilter(voice);
    this.watchMutedTalk();
  }

  /**
   * Listen for talking only while muted on purpose (not deafened, which is a choice to be away), and
   * only until the nudge has shown once. Any change of mute starts it over.
   */
  private watchMutedTalk(): void {
    const watch = this.state.muted && this.state.deafened !== true && this.state.hasMic && this.talkMeter !== null && !this.closed;
    if (watch) {
      if (this.talkTimer || this.talkNudged) return;
      this.talkTimer = setInterval(() => {
        // A hidden tab can't show the nudge, so it isn't spent there.
        if (typeof document !== "undefined" && document.hidden) return this.mutedTalk.reset();
        if (!this.mutedTalk.sample(this.talkMeter?.instant() ?? 0)) return;
        this.stopTalkTimer();
        this.talkNudged = true;
        this.mutedTalking = true;
        this.talkHide = setTimeout(() => { this.talkHide = null; this.mutedTalking = false; this.emit(); }, 6000);
        this.emit();
      }, TALK_SAMPLE_MS);
      return;
    }
    this.stopTalkTimer();
    this.talkNudged = false;
    if (this.talkHide) clearTimeout(this.talkHide);
    this.talkHide = null;
    this.mutedTalking = false;
  }

  private stopTalkTimer(): void {
    if (this.talkTimer) clearInterval(this.talkTimer);
    this.talkTimer = null;
    this.mutedTalk.reset();
  }

  /** The mic went away mid-call (unplugged, or turned off in the system): move to another one if there is one. */
  private micEnded(voice: Voice): void {
    // Checked when its turn in the queue comes: a mic picked meanwhile has already replaced this one.
    const current = () => voice === this.voice && !this.closed;
    const still = () => {
      if (!current()) return false;
      // A device that keeps dropping (a flaky USB or Bluetooth link) would make this loop: stop and let you choose.
      // Two quick ones are allowed; a Bluetooth headset often reconnects once right after it's picked up.
      const now = Date.now();
      this.micRecoveries = this.micRecoveries.filter((at) => now - at < MIC_FLAP_MS);
      if (this.micRecoveries.length >= 2) throw new Error("The microphone keeps dropping");
      return true;
    };
    // The default device; the saved choice stays, so plugging it back in and picking it again is one click.
    this.replaceMic(null, { still })
      .then((applied) => {
        if (!applied || this.closed) return;
        this.micRecoveries.push(Date.now());
        const label = this.voice?.label;
        this.notice = label ? `Your microphone disconnected. Switched to ${label}.` : "Your microphone disconnected. Switched to another microphone.";
        this.emit();
      })
      .catch(() => {
        if (!current()) return;
        // Keep it in place, so Turn on mic swaps a new one in without renegotiating; only its processing and meters stop.
        voice.dispose();
        this.micMeter?.dispose();
        this.micMeter = null;
        this.talkMeter?.dispose();
        this.talkMeter = null;
        this.state = { ...this.state, hasMic: false };
        this.notice = MIC_GONE;
        this.broadcastState();
      });
  }

  private applyNoiseFilter(voice: Voice): void {
    voice.setFiltered(this.noiseFilter).catch((err: unknown) => {
      console.warn(err);
      if (voice !== this.voice || !this.noiseFilter) return;
      this.notice = "Couldn't start the noise filter. Friends hear your microphone without it.";
      this.emit();
    });
  }

  setNoiseFilter(on: boolean): void {
    this.noiseFilter = on;
    try { localStorage.setItem("streamroom:noise-filter", on ? "on" : "off"); } catch { /* Storage is optional. */ }
    if (this.voice) this.applyNoiseFilter(this.voice);
    this.emit();
  }

  private broadcastState(): void {
    this.sig.send({ t: "state", state: this.state });
    this.watchMutedTalk();
    this.emit();
  }

  setMuted(muted: boolean): void {
    // Unmuting while deafened means coming back: hear the room again too.
    if (!muted && this.state.deafened) this.audio.setDeafened(false);
    this.state = { ...this.state, muted, deafened: muted && this.state.deafened === true };
    for (const t of this.mic?.getAudioTracks() ?? []) t.enabled = !muted;
    this.broadcastState();
  }

  /** Hear nothing and say nothing, then come back with the mic as it was. */
  setDeafened(deafened: boolean): void {
    if (deafened === (this.state.deafened === true)) return;
    if (deafened) this.mutedBeforeDeafen = this.state.muted;
    const muted = deafened || this.mutedBeforeDeafen;
    this.audio.setDeafened(deafened);
    this.state = { ...this.state, muted, deafened };
    for (const t of this.mic?.getAudioTracks() ?? []) t.enabled = !muted;
    this.broadcastState();
  }

  /**
   * Swap the microphone device without renegotiating. Resolves true once the new mic is in use; false if
   * it was skipped (left the room, or `still()` said no). `exact` refuses the default mic as a stand-in.
   */
  private replaceMic(deviceId: string | null, { still = () => true, exact = false }: { still?: () => boolean; exact?: boolean } = {}): Promise<boolean> {
    const run = this.micQueue.then(() => (still() ? this.replaceMicNow(deviceId, exact) : false));
    this.micQueue = run.catch(() => undefined);
    return run;
  }

  private async replaceMicNow(deviceId: string | null, exact: boolean): Promise<boolean> {
    if (this.closed) return false;
    const raw = await getMic(deviceId, { fallback: !exact });
    // Left the room while this mic opened.
    if (this.closed) { this.stopTracks(raw); return false; }
    const picked = raw.getAudioTracks()[0]?.getSettings().deviceId;
    const next = new Voice(raw);
    const track = next.stream.getAudioTracks()[0] ?? null;
    if (!this.mic) {
      // Joined without a mic: start sending one now (this renegotiates).
      this.setVoice(next);
      for (const [link, s] of this.senders) s.mic = this.sendMic(link, next.stream);
    } else {
      if (track) track.enabled = !this.state.muted;
      try {
        await Promise.all([...this.senders.values()].map((s) => s.mic?.sender.replaceTrack(track)));
      } catch (err) {
        next.dispose();
        throw err;
      }
      if (this.closed) { next.dispose(); return false; }
      this.setVoice(next);
      // A friend who connected during the swap was handed the old mic, which setVoice just stopped.
      for (const s of this.senders.values()) {
        if (s.mic && s.mic.sender.track !== track) void s.mic.sender.replaceTrack(track).catch(() => undefined);
      }
    }
    this.micDeviceId = picked ?? deviceId;
    this.state = { ...this.state, hasMic: true };
    if (this.notice === MIC_GONE) this.notice = null;
    this.broadcastState();
    return true;
  }

  /** A mic picked by name is remembered for the next call. A busy or missing one fails rather than standing in the default. */
  async switchMic(deviceId: string): Promise<void> {
    if (!(await this.replaceMic(deviceId, { exact: true }))) return;
    // A mic you chose starts a fresh count of drops.
    this.micRecoveries = [];
    if (this.micDeviceId) saveMic({ id: this.micDeviceId, label: this.voice?.label ?? "" });
  }

  async enableMic(): Promise<void> {
    if (await this.replaceMic(this.micDeviceId)) this.micRecoveries = [];
  }

  async setSpeaker(deviceId: string): Promise<void> {
    await this.audio.setSink(deviceId);
    this.speakerId = deviceId;
    this.speakerChosen = deviceId !== "";
    this.speakerMoved = false;
    try { localStorage.setItem("streamroom:speaker", deviceId); } catch { /* Storage is optional. */ }
    this.emit();
  }

  clearNotice(): void { this.notice = null; this.emit(); }

  private readonly onDeviceChange = () => void this.avoidReplayer();

  /**
   * FxSound and similar tools replay every app's sound from their own program. A call played
   * through one reaches friends again twice over: in a system-audio share, and past the mic's echo
   * canceller, which can't recognize the reshaped sound. So friends hear their own voice. Play the
   * call straight on the device underneath instead, unless the user picked a device themselves.
   */
  private async avoidReplayer(): Promise<void> {
    if (this.speakerChosen || !canPickSpeaker()) return;
    const route = speakerBehindReplayer(await navigator.mediaDevices.enumerateDevices().catch(() => []));
    if (this.speakerChosen || this.phase === "left") return;
    if (!route) {
      // The default is a real device again: follow it.
      if (this.speakerMoved) await this.audio.setSink("").then(() => { this.speakerId = ""; this.speakerMoved = false; this.emit(); }, () => undefined);
      return;
    }
    if (route.deviceId === null) {
      if (this.replayerNoticed) return;
      this.replayerNoticed = true;
      this.notice = `Your sound goes through ${route.replayer}, so your friends hear their own voice. Open the menu next to Mute and pick your headphones under "Call plays on".`;
      this.emit();
      return;
    }
    if (route.deviceId === this.speakerId) return;
    const deviceId = route.deviceId;
    try { await this.audio.setSink(deviceId); } catch { return; }
    if (this.speakerChosen) return;
    this.speakerId = deviceId;
    this.speakerMoved = true;
    this.replayerNoticed = true;
    this.notice = `Your sound goes through ${route.replayer}, which makes your friends hear their own voice. The call now plays straight on ${route.label}.`;
    this.emit();
  }

  async startShare(presetId: PresetId): Promise<void> {
    const stream = await getScreen(PRESETS[presetId]);
    // Left the room while the picker was open.
    if (this.closed) return this.stopTracks(stream);
    if (this.screen) this.stopShare();
    this.screen = stream;
    stream.getVideoTracks()[0]?.addEventListener("ended", () => {
      // The browser's own "Stop sharing" button.
      if (this.screen === stream) this.stopShare();
    });
    this.browserAudio = stream.getAudioTracks()[0] ?? null;
    this.noDisplayAudio = !this.browserAudio;
    this.callInDisplayAudio = capturesCallAudio(stream);
    try { await this.switchShareAudio(this.audioSource); }
    catch { this.audioSource = "browser"; this.notice = "Couldn't open the saved audio source. Choose another source."; }
    if (this.screen !== stream) return;
    this.state = { ...this.state, share: { streamId: stream.id, ...sharePresetFields(presetId), hasAudio: stream.getAudioTracks().length > 0 } };
    for (const [link, s] of this.senders) {
      const remote = this.remotes.get(link.remoteId);
      s.screen = this.sendScreen(link, stream, presetId, remote !== undefined && this.watchesMyShare(remote));
      s.screenAudio = s.screen.find((t) => t.sender.track?.kind === "audio") ?? null;
    }
    this.watchStrain();
    this.broadcastState();
  }

  /**
   * Change where the share's sound comes from. Switches run one at a time in the order picked, so
   * two quick picks can't interleave on a friend's sender and leave them on a stopped source.
   */
  switchShareAudio(source: string): Promise<void> {
    // A pick belongs to the share it was made on, not one started while it waited in line.
    const stream = this.screen;
    const run = this.shareAudioQueue.then(() => this.switchShareAudioNow(source, stream));
    this.shareAudioQueue = run.catch(() => undefined);
    return run;
  }

  private async switchShareAudioNow(source: string, stream: MediaStream | null): Promise<void> {
    if (!stream || this.screen !== stream) return;
    // Bumped by stopShare: a share stopped (or replaced) mid-switch takes its senders with it.
    const revision = this.audioRevision;
    const current = () => this.screen === stream && revision === this.audioRevision;
    let track: MediaStreamTrack | null = null;
    if (source === "browser") track = this.browserAudio;
    else if (source !== "none") {
      const capture = await navigator.mediaDevices.getUserMedia({ audio: micConstraints(source, true), video: false });
      track = capture.getAudioTracks()[0] ?? null;
      if (track) track.contentHint = "music";
    }
    const drop = () => { if (track !== this.browserAudio) track?.stop(); };
    if (!current()) return drop();
    // The sound friends get now. A switch that fails partway puts everyone back on it, instead of
    // leaving some on a source that's about to be stopped.
    const committed = stream.getAudioTracks()[0] ?? null;
    const switched: ShareAudioChange[] = [];
    try {
      for (const [link, s] of this.senders) {
        if (!current()) break;
        // Not attached yet (a friend still joining): attach() sends the stream as it is by then.
        if (s.screen.length === 0) continue;
        const t = s.screenAudio;
        if (t) {
          try { await t.sender.replaceTrack(track); }
          catch (error) {
            // A friend who left meanwhile, or a share stopped meanwhile, doesn't fail the switch.
            if (this.senders.get(link) !== s || !current()) continue;
            throw error;
          }
          switched.push({ link, s, t, added: false });
        } else if (track) {
          const added = link.addTrack(track, stream, { maxBitrate: AUDIO_MAX_BITRATE });
          s.screenAudio = added;
          s.screen.push(added);
          switched.push({ link, s, t: added, added: true });
        }
      }
    } catch (error) {
      try { await this.undoShareAudio(switched, track, committed, stream); }
      finally { drop(); }
      throw error;
    }
    if (!current()) return drop();
    for (const old of stream.getAudioTracks()) { stream.removeTrack(old); if (old !== this.browserAudio && old !== track) old.stop(); }
    if (track) stream.addTrack(track);
    // A friend whose screen was attached while this switch waited got the old sound, which was just stopped.
    const done = new Set(switched.map((c) => c.s));
    const catchUp: Promise<void>[] = [];
    for (const [link, s] of this.senders) {
      if (done.has(s) || s.screen.length === 0) continue;
      const t = s.screenAudio;
      if (t) { if (t.sender.track !== track) catchUp.push(t.sender.replaceTrack(track).catch(() => this.resendShareAudio(link, s, t, stream))); }
      else if (track) {
        s.screenAudio = link.addTrack(track, stream, { maxBitrate: AUDIO_MAX_BITRATE });
        s.screen.push(s.screenAudio);
      }
    }
    this.audioSource = source;
    this.notice = null;
    try { localStorage.setItem("streamroom:share-audio", source); } catch { /* Storage is optional. */ }
    if (this.state.share) this.state = { ...this.state, share: { ...this.state.share, hasAudio: track !== null } };
    this.broadcastState();
    // Hold the next pick until these settle, so it never works on a sender being replaced.
    await Promise.all(catchUp);
  }

  /** Put friends this switch moved back on `committed`, unless something newer has moved them since. */
  private async undoShareAudio(switched: ShareAudioChange[], track: MediaStreamTrack | null, committed: MediaStreamTrack | null, stream: MediaStream): Promise<void> {
    for (const { link, s, t, added } of switched) {
      if (this.senders.get(link) !== s || s.screenAudio !== t || t.sender.track !== track) continue;
      if (added) {
        link.removeTrack(t);
        s.screen = s.screen.filter((x) => x !== t);
        s.screenAudio = null;
      } else {
        await t.sender.replaceTrack(committed).catch(() => this.resendShareAudio(link, s, t, stream));
      }
    }
  }

  /**
   * A friend's sender refused a track, so it may still carry one that's about to be stopped (or the
   * sound they should no longer get). Replace the sender with a fresh one carrying the share's sound.
   */
  private resendShareAudio(link: PeerLink, s: LinkSenders, t: RTCRtpTransceiver, stream: MediaStream): void {
    if (this.senders.get(link) !== s || s.screenAudio !== t || this.screen !== stream) return;
    link.removeTrack(t);
    s.screen = s.screen.filter((x) => x !== t);
    s.screenAudio = null;
    const sound = stream.getAudioTracks()[0];
    if (sound) {
      s.screenAudio = link.addTrack(sound, stream, { maxBitrate: AUDIO_MAX_BITRATE });
      s.screen.push(s.screenAudio);
    }
  }

  /**
   * Change the share's quality without stopping it, so viewers keep their stage, pop-out and marks.
   * Changes run one at a time in the order picked, so the last pick is the one that stays.
   */
  setSharePreset(presetId: PresetId): Promise<void> {
    // A pick belongs to the share it was made on, not one started while it waited in line.
    const stream = this.screen;
    const run = this.presetQueue.then(() => this.setSharePresetNow(presetId, stream));
    this.presetQueue = run.catch(() => undefined);
    return run;
  }

  private async setSharePresetNow(presetId: PresetId, stream: MediaStream | null): Promise<void> {
    if (!stream || stream !== this.screen || !this.state.share || sharePreset(this.state.share) === presetId) return;
    const preset = PRESETS[presetId];
    const video = stream.getVideoTracks()[0];
    if (video) {
      await video.applyConstraints({ width: { max: preset.width }, height: { max: preset.height }, frameRate: { ideal: preset.frameRate, max: preset.frameRate } });
      video.contentHint = preset.contentHint;
    }
    if (this.screen !== stream || !this.state.share) return;
    this.state = { ...this.state, share: { ...this.state.share, ...sharePresetFields(presetId) } };
    for (const remote of this.remotes.values()) this.updateScreenVideo(remote);
    // The new quality ramps up from scratch: judge it on its own.
    this.watchStrain();
    this.broadcastState();
  }

  /** Hide the strain note for this share at this quality, and stop checking until the quality changes. */
  dismissStrain(): void {
    this.stopStrain();
    this.emit();
  }

  private watchStrain(): void {
    this.stopStrain();
    if (this.screen) this.strainTimer = setInterval(() => void this.sampleStrain(), STRAIN_SAMPLE_MS);
  }

  private stopStrain(): void {
    if (this.strainTimer) clearInterval(this.strainTimer);
    this.strainTimer = null;
    // A sample still reading stats belongs to the old share or quality: it's dropped when it lands.
    this.strainGen++;
    this.strain.reset();
    this.shareStrain = null;
  }

  private async sampleStrain(): Promise<void> {
    const gen = this.strainGen;
    const share = this.state.share;
    if (!this.screen || !share || this.strainBusy === gen) return;
    this.strainBusy = gen;
    // Keyed by the screen sender, not the friend: a reconnect gets a new one and its own warm-up.
    const reasons = new Map<RTCRtpTransceiver, string | null | undefined>();
    const names = new Map<RTCRtpTransceiver, string>();
    try {
      await Promise.all([...this.remotes.values()].map(async (remote) => {
        const link = remote.link;
        const s = link ? this.senders.get(link) : undefined;
        const video = s?.screen.find((t) => t !== s.screenAudio && t.sender.track?.kind === "video");
        // A paused sender has no picture to lower. The last requested change can have failed.
        if (!link || !video || video.sender.getParameters().encodings?.[0]?.active === false) return;
        names.set(video, remote.info.name);
        reasons.set(video, undefined);
        // A blip doesn't count either way. A longer outage (the link restarts ICE after 4 s, keeping
        // this sender) is forgotten, so the ramp-up after it gets a fresh warm-up.
        if (link.state !== "connected") {
          const out = (this.strainOffline.get(video) ?? 0) + 1;
          this.strainOffline.set(video, out);
          if (out > STRAIN_BLIP_ROUNDS) reasons.delete(video);
          return;
        }
        this.strainOffline.delete(video);
        try {
          (await video.sender.getStats()).forEach((r: { type?: string; kind?: string; qualityLimitationReason?: unknown }) => {
            if (r.type === "outbound-rtp" && r.kind === "video") reasons.set(video, typeof r.qualityLimitationReason === "string" ? r.qualityLimitationReason : null);
          });
        } catch { /* Unread this round; the friend keeps their history. */ }
      }));
    } finally {
      if (this.strainBusy === gen) this.strainBusy = null;
    }
    // Stopped, replaced, dismissed or changed quality while the stats were read.
    if (gen !== this.strainGen) return;
    const strained = this.strain.round(reasons);
    const next: ShareStrainView | null = strained && {
      names: strained.viewers.map((t) => names.get(t) ?? "A friend"),
      everyone: strained.viewers.length === reasons.size,
      reason: strained.reason,
      lower: [...LOWER_PRESET[sharePreset(share)]],
    };
    if (JSON.stringify(next) === JSON.stringify(this.shareStrain)) return;
    this.shareStrain = next;
    this.emit();
  }

  stopShare(): void {
    this.audioRevision++;
    // A switch still running belongs to this share and gives up (see audioRevision); the next
    // share's switches don't wait for it.
    this.shareAudioQueue = Promise.resolve();
    this.stopStrain();
    this.browserAudio?.stop();
    this.browserAudio = null;
    this.noDisplayAudio = false;
    this.callInDisplayAudio = false;
    for (const [link, s] of this.senders) {
      for (const t of s.screen) link.removeTrack(t);
      s.screen = [];
      s.screenAudio = null;
    }
    this.stopTracks(this.screen);
    this.screen = null;
    this.state = { ...this.state, share: null };
    this.broadcastState();
  }

  // ---------------------------------------------------------------------------
  // Chat and files

  setChatOpen(open: boolean): void {
    this.chatOpen = open;
    if (open) this.unread = 0;
    this.emit();
  }

  setBoardOpen(open: boolean): void {
    this.boardOpen = open;
    if (open) this.boardUnseen = false;
    this.emit();
  }

  /** False when the message wasn't sent; the composer keeps it. */
  sendChat(text: string): Promise<boolean> {
    const body = parseChatBody({ kind: "text", text });
    if (!body) {
      this.notice = "Write a message with visible text before sending.";
      this.emit();
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      if (!this.sendChatBody(body, resolve)) resolve(false);
    });
  }

  private keepDownloads(history: ChatEntry[]): ChatEntry[] {
    return retainFileCards(this.chat, history, this.transfers.view());
  }

  private settleChat(pending: (typeof this.pendingChat)[number], accepted: boolean): void {
    clearTimeout(pending.timer);
    this.pendingChat.splice(this.pendingChat.indexOf(pending), 1);
    if (!accepted && pending.body.kind === "file") this.transfers.unshare(pending.body.file.id);
    pending.resolve(accepted);
  }

  private sendChatBody(body: ChatBody, resolve: (ok: boolean) => void = () => {}): boolean {
    if (this.phase !== "in-call" || !this.sig.open) {
      this.notice = "You're not connected to the room right now. Try again in a moment.";
    } else if (!this.chatBucket.take()) {
      this.notice = "You're sending messages too fast. Wait a moment and try again.";
    } else {
      const pending = {
        body, sender: this.selfId, afterSeq: this.lastSeq, resolve,
        timer: setTimeout(() => {
          // Delivery is unknown. Restoring the draft here could send it twice.
          this.settleChat(pending, true);
          this.notice = "Could not confirm delivery. Check the chat history before sending again.";
          this.emit();
        }, 30_000),
      };
      this.pendingChat.push(pending);
      this.sig.send({ t: "chat", body });
      return true;
    }
    this.emit();
    return false;
  }

  /**
   * Offer files in the chat. Friends download them straight from this tab while it stays open.
   * Returns the files that are fine but couldn't be sent right now, so the caller can keep them.
   */
  shareFiles(files: readonly File[]): File[] {
    const refused: string[] = [];
    const retry: File[] = [];
    for (const file of files) {
      const id = randomId(12);
      // A type with parameters ("text/plain;charset=utf-8") isn't worth refusing the file over.
      const meta = parseFileMeta({ id, name: file.name, size: file.size, mime: file.type }) ?? parseFileMeta({ id, name: file.name, size: file.size, mime: "" });
      if (!meta) {
        refused.push(file.size > MAX_FILE_BYTES ? `${file.name} is over 1 GiB.` : file.size === 0 ? `${file.name} is empty.` : `${file.name} can't be sent.`);
        continue;
      }
      this.transfers.offer(meta, file);
      if (!this.sendChatBody({ kind: "file", file: meta })) {
        this.transfers.unshare(meta.id);
        retry.push(file);
      }
    }
    if (retry.length > 0) refused.push(`${retry.length === 1 ? `${retry[0]!.name} was` : `${retry.length} files were`} not shared yet. ${this.notice ?? "Try again."}`);
    if (refused.length > 0) {
      this.notice = refused.join(" ");
      this.emit();
    }
    return retry;
  }

  /** This tab's copy of a file it shared, while it still offers it. */
  localFile(file: FileId): Blob | null {
    return this.transfers.offered(file);
  }

  /** Small pictures load as they arrive so the chat can show them, once per file per tab. */
  private fetchPreview(entry: ChatEntry): void {
    if (entry.body.kind !== "file" || this.ownIds.has(entry.from) || !this.remotes.has(entry.from)) return;
    const { file } = entry.body;
    const key = downloadKey(entry.from, file.id);
    if (file.size > PREVIEW_FETCH_BYTES || previewKind(file.mime) !== "image" || this.previewFetched.has(key)) return;
    this.previewFetched.add(key);
    this.transfers.download(entry.from, file);
  }

  download(entry: ChatEntry): void {
    if (entry.body.kind !== "file" || this.ownIds.has(entry.from)) return;
    const problem = this.transfers.download(entry.from, entry.body.file);
    if (problem) {
      this.notice = problem;
      this.emit();
    }
  }

  resumeDownload(from: MemberId, file: FileId): void {
    this.transfers.resume(from, file);
  }

  /** Cancel a download, or let go of a finished one's memory. */
  discardDownload(from: MemberId, file: FileId): void {
    this.transfers.discard(from, file);
  }

  unshareFile(file: FileId): void {
    this.transfers.unshare(file);
  }

  setLocked(locked: boolean): void {
    this.sig.send({ t: "lock", locked });
  }

  /** Host only. Everyone gets the empty board back as a new generation, like a compaction. */
  clearBoard(): void {
    if (!this.boardCanClear) return;
    if (!this.online) {
      this.notice = "Reconnect to clear the board.";
      this.boardNoticeSeq = this.noticeSeq;
      this.emit();
      return;
    }
    this.sig.send({ t: "board-clear" });
  }

  /** Resolve with a toast once the server confirms the friend's departure. */
  async remove(id: MemberId): Promise<string | null> {
    const name = this.remotes.get(id)?.info.name;
    if (name === undefined || this.pendingRemovals.has(id)) return null;
    if (this.phase !== "in-call" || !this.sig.open) {
      this.notice = removalDropped(name);
      this.emit();
      return null;
    }
    return new Promise((resolve) => {
      this.pendingRemovals.set(id, { name, resolve });
      this.sig.send({ t: "remove", id });
    });
  }

  private cancelRemovals(): void {
    for (const { resolve } of this.pendingRemovals.values()) resolve(null);
    this.pendingRemovals.clear();
  }

  /** Their seat went before the server answered (it gives up on them sooner than we do). */
  private forgetRemoval(id: MemberId): void {
    this.pendingRemovals.get(id)?.resolve(null);
    this.pendingRemovals.delete(id);
  }

  /** A friend's voice. Remembered by name, so it survives reconnects and the next call. */
  setVolume(id: MemberId, volume: number): void {
    const r = this.remotes.get(id);
    if (!r) return;
    r.volume = volume;
    this.applyVolumes(r);
    saveVolumes(r.info.name, { voice: r.volume, share: r.shareVolume });
    this.emit();
  }

  /** The sound of a friend's shared screen, apart from their voice. */
  setShareVolume(id: MemberId, volume: number): void {
    const r = this.remotes.get(id);
    if (!r) return;
    r.shareVolume = volume;
    this.applyVolumes(r);
    saveVolumes(r.info.name, { voice: r.volume, share: r.shareVolume });
    this.emit();
  }

  private volumeFor(remote: Remote, streamId: string): number {
    return streamId === remote.info.state.share?.streamId || remote.shareStreams.has(streamId) ? remote.shareVolume : remote.volume;
  }

  private applyVolumes(remote: Remote): void {
    for (const id of remote.streams.keys()) this.audio.setVolume(`${remote.info.id}/${id}`, this.volumeFor(remote, id));
  }

  setRoomSounds(on: boolean): void {
    this.roomSounds = on;
    try { localStorage.setItem("streamroom:room-sounds", on ? "on" : "off"); } catch { /* Storage is optional. */ }
    this.emit();
  }

  /** One tone for a burst of lines, whether they arrive live or with a rejoin. */
  private chatCue(): void {
    if (Date.now() - this.lastChatCue <= CHAT_CUE_GAP_MS) return;
    this.lastChatCue = Date.now();
    this.cue("chat");
  }

  private startGoneTimer(id: MemberId): void {
    this.goneTimers.set(id, setTimeout(() => {
      this.goneTimers.delete(id);
      const remote = this.remotes.get(id);
      if (remote?.away) {
        this.dropRemote(id);
        this.forgetRemoval(id);
        this.leaveCue(remote.info.name);
        this.emit();
      }
      this.transfers.memberGone(id);
    }, MEMBER_GONE_MS));
  }

  /** Chime "left" unless they're back within moments (see member-joined). */
  private leaveCue(name: string): void {
    clearTimeout(this.leaving.get(name));
    this.leaving.set(name, setTimeout(() => { this.leaving.delete(name); this.cue("leave"); }, LEAVE_CUE_DELAY_MS));
  }

  private clearLeaving(): void {
    for (const timer of this.leaving.values()) clearTimeout(timer);
    this.leaving.clear();
  }

  private cue(cue: Cue): void {
    // A system-audio share would carry the tone to friends.
    if (!this.roomSounds || this.phase !== "in-call" || (this.callInDisplayAudio && this.audioSource === "browser")) return;
    this.cues.play(cue);
  }

  /** Speaking level 0..1 for a member, or for yourself with "self". Cheap enough to call per frame. */
  levelOf(id: MemberId | "self"): number {
    if (id === "self") return this.state.muted ? 0 : (this.micMeter?.level() ?? 0);
    const r = this.remotes.get(id);
    if (!r || r.info.state.muted) return 0;
    const shareId = r.info.state.share?.streamId;
    if (!r.meter) {
      const voice = [...r.streams.values()].find((s) => s.id !== shareId && s.getAudioTracks().length > 0);
      if (!voice) return 0;
      r.meter = { streamId: voice.id, meter: this.audio.meter(voice) };
    }
    return r.meter.meter.level();
  }

  private stopTracks(stream: MediaStream | null): void {
    for (const t of stream?.getTracks() ?? []) t.stop();
  }

  // ---------------------------------------------------------------------------
  // Stats

  async stats(): Promise<PeerStats[]> {
    const out: PeerStats[] = [];
    for (const remote of this.remotes.values()) {
      const link = remote.link;
      if (!link) continue;
      const senders = this.senders.get(link);
      const byMid = (mid: string | null) => (mid === null ? undefined : link.pc.getTransceivers().find((t) => t.mid === mid));
      const labelFor = (direction: "in" | "out", kind: "audio" | "video", mid: string | null): MediaLabel => {
        if (kind === "video") return "screen";
        const t = byMid(mid);
        if (direction === "out") return t && senders?.mic === t ? "voice" : "screen audio";
        const share = remote.info.state.share;
        const screenStream = share ? remote.streams.get(share.streamId) : undefined;
        return t && screenStream?.getTrackById(t.receiver.track.id) ? "screen audio" : "voice";
      };
      const maxBitrateFor = (mid: string | null) => byMid(mid)?.sender.getParameters().encodings?.[0]?.maxBitrate ?? null;
      out.push(await this.sampler.sample(link.pc, { peerId: remote.info.id, name: remote.info.name, iceRestarts: link.iceRestarts }, labelFor, maxBitrateFor));
    }
    return out;
  }
}

/** The browser's voter secret, made on first use. Without storage it lasts as long as the tab. */
function readVoterSecret(): string {
  const key = "streamroom:voter";
  try {
    const saved = localStorage.getItem(key);
    if (saved && /^[A-Za-z0-9_-]{22}$/.test(saved)) return saved;
    const made = randomId(16);
    localStorage.setItem(key, made);
    return localStorage.getItem(key) ?? made;
  } catch {
    return randomId(16);
  }
}

export function readResume(roomId: RoomId): string | null {
  try {
    return sessionStorage.getItem(`streamroom:resume:${roomId}`);
  } catch {
    return null;
  }
}

function clearResume(roomId: RoomId): void {
  try { sessionStorage.removeItem(`streamroom:resume:${roomId}`); } catch { /* Private mode. */ }
}

function writeResume(roomId: RoomId, token: string): void {
  try {
    sessionStorage.setItem(`streamroom:resume:${roomId}`, token);
  } catch {
    // Private mode: reconnects still work within this page.
  }
}

function savedSpeaker(): string {
  try { return localStorage.getItem("streamroom:speaker") ?? ""; } catch { return ""; }
}

function savedNoiseFilter(): boolean {
  try { return localStorage.getItem("streamroom:noise-filter") !== "off"; } catch { return true; }
}

function hasTurn(servers: RTCIceServer[]): boolean {
  return servers.some((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]).some((url) => /^turns?:/.test(url)));
}

function savedRoomSounds(): boolean {
  try { return localStorage.getItem("streamroom:room-sounds") !== "off"; } catch { return true; }
}

function sharePresetFields(quality: PresetId): Pick<ShareState, "preset"> & { quality: PresetId } {
  return { preset: quality === "saver" ? "text" : quality, quality };
}

/** How our screen's picture goes to one friend: paused when they aren't watching it. */
function screenVideoOptions(presetId: PresetId, watched: boolean): SendOptions {
  const preset = PRESETS[presetId];
  return { maxBitrate: preset.maxBitrate, maxFramerate: preset.frameRate, degradation: preset.degradation, active: watched };
}

interface Volumes { voice: number; share: number }

function volumeKey(name: string): string {
  return `streamroom:volume:${name.trim().toLowerCase()}`;
}

/** Per-friend volumes, keyed by name: member ids change on every reconnect. */
export function savedVolumes(name: string): Volumes {
  const level = (v: unknown) => (typeof v === "number" && v >= 0 && v <= 1 ? v : 1);
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(volumeKey(name)) ?? "null");
    const v = (typeof raw === "object" && raw !== null ? raw : {}) as Partial<Record<keyof Volumes, unknown>>;
    return { voice: level(v.voice), share: level(v.share) };
  } catch {
    return { voice: 1, share: 1 };
  }
}

function saveVolumes(name: string, v: Volumes): void {
  try {
    if (v.voice === 1 && v.share === 1) localStorage.removeItem(volumeKey(name));
    else localStorage.setItem(volumeKey(name), JSON.stringify(v));
  } catch { /* Storage is optional. */ }
}

function savedAudioSource(): string {
  try { return localStorage.getItem("streamroom:share-audio") || "browser"; } catch { return "browser"; }
}

/** The server is trusted, but a file name is shown and saved under, so check it again here. */
function validEntry(raw: unknown): ChatEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const e = raw as Partial<ChatEntry>;
  const body = parseChatBody(e.body);
  const name = cleanName(e.name);
  if (!body || name === null || !isMemberId(e.from) || typeof e.seq !== "number" || typeof e.at !== "number") return null;
  return { seq: e.seq, from: e.from, name, at: e.at, body };
}

export function retainFileCards(previous: ChatEntry[], history: ChatEntry[], transfers: TransfersView): ChatEntry[] {
  const keep = (e: ChatEntry) => e.body.kind === "file" && (transfers.incoming.has(downloadKey(e.from, e.body.file.id)) || transfers.offered.has(e.body.file.id));
  const keys = new Set(history.map((e) => `${e.from}/${e.seq}`));
  const saved = previous.filter((e) => keep(e) && !keys.has(`${e.from}/${e.seq}`));
  return [...saved, ...history.slice(0, -MAX_CHAT_ENTRIES).filter(keep), ...history.slice(-MAX_CHAT_ENTRIES)];
}
