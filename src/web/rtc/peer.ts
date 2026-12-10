// One RTCPeerConnection to one remote member, using MDN's "perfect negotiation" pattern.
// Every local track gets its own sendonly transceiver, so adding or removing a screen share is
// just add/stop + renegotiate, and simultaneous changes on both ends resolve via politeness.

import type { MemberId, SignalData } from "../../shared/protocol.ts";
import { mungeOpus, sdpFingerprint } from "../../shared/sdp.ts";
import { setVideoCodecPreferences } from "./media.ts";
import type { DegradationPreference } from "./presets.ts";

export interface SendOptions {
  maxBitrate: number;
  maxFramerate?: number;
  degradation?: DegradationPreference;
  /** False pauses sending without renegotiating: nothing goes out until it's true again. Default true. */
  active?: boolean;
}

export interface PeerEvents {
  signal(data: SignalData): void;
  track(track: MediaStreamTrack, streams: readonly MediaStream[]): void;
  /** A data channel this side created at startup ("ctl") or the remote side opened. */
  channel(channel: RTCDataChannel): void;
  change(): void;
  /** The "ctl" channel closed while this link is open: the other end closed or replaced its connection. */
  lost(): void;
}

interface Outgoing {
  transceiver: RTCRtpTransceiver;
  options: SendOptions;
}

const DISCONNECT_RESTART_MS = 4000;

export class PeerLink {
  readonly pc: RTCPeerConnection;
  private makingOffer = false;
  private ignoreOffer = false;
  private settingRemoteAnswer = false;
  private readonly outgoing = new Set<Outgoing>();
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private ctl: RTCDataChannel | null = null;
  iceRestarts = 0;

  constructor(
    readonly remoteId: MemberId,
    readonly polite: boolean,
    config: RTCConfiguration,
    private readonly events: PeerEvents,
  ) {
    const pc = new RTCPeerConnection(config);
    this.pc = pc;

    pc.onnegotiationneeded = async () => {
      try {
        this.makingOffer = true;
        await pc.setLocalDescription();
        this.sendDescription();
      } catch (err) {
        console.warn(`[${remoteId}] offer failed`, err);
      } finally {
        this.makingOffer = false;
      }
    };
    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.events.signal({ candidate: candidate.toJSON() as SignalData["candidate"] });
    };
    pc.onicecandidateerror = (e) => {
      // 701 (unreachable) is routine for interfaces with no route; anything else is worth seeing.
      if (e.errorCode !== 701) console.warn(`[${remoteId}] ICE candidate error ${e.errorCode} ${e.errorText} (${e.url})`);
    };
    pc.ontrack = ({ track, streams, transceiver }) => {
      // Ask for our codec order on the receiving side too, before the answer is created.
      if (track.kind === "video") setVideoCodecPreferences(transceiver);
      this.events.track(track, streams);
    };
    pc.onsignalingstatechange = () => {
      if (pc.signalingState === "stable") void this.applySendParameters();
    };
    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === "failed") this.restartIce();
      if (state === "disconnected") {
        this.disconnectTimer ??= setTimeout(() => {
          this.disconnectTimer = null;
          if (pc.connectionState === "disconnected") this.restartIce();
        }, DISCONNECT_RESTART_MS);
      } else if (this.disconnectTimer) {
        clearTimeout(this.disconnectTimer);
        this.disconnectTimer = null;
      }
      this.events.change();
    };
    pc.ondatachannel = ({ channel }) => {
      if (channel.label === "ctl") this.watchCtl(channel);
      this.events.channel(channel);
    };
    // Only the impolite side creates the control channel, so it offers first even when neither
    // side has media, and the polite side's bounded wait for that first offer is normally met.
    if (!polite) {
      const ctl = pc.createDataChannel("ctl", { ordered: true });
      this.watchCtl(ctl);
      this.events.channel(ctl);
    }
  }

  private watchCtl(ctl: RTCDataChannel): void {
    // A second "ctl" from the other end is closed as a duplicate (Transfers.bindCtl); its close says nothing about this link.
    if (this.ctl) return;
    this.ctl = ctl;
    ctl.addEventListener("close", () => { if (!this.closed && this.ctl === ctl) this.events.lost(); });
  }

  /** Connected end to end and still carrying data: the other end's connection is the one we know. */
  get alive(): boolean {
    return !this.closed && this.ctl?.readyState === "open" && this.state !== "failed" && this.state !== "closed";
  }

  /** An offer or answer from another DTLS certificate than the one we hold: the other end built a new connection. */
  fromNewConnection(data: SignalData): boolean {
    const sdp = data.description?.sdp;
    const current = this.pc.remoteDescription?.sdp;
    if (!sdp || !current) return false;
    const next = sdpFingerprint(sdp);
    return next !== null && next !== sdpFingerprint(current);
  }

  /**
   * Signaling is back at both ends. Send our pending offer again: one sent while it was down never
   * arrived. With none pending, a link that isn't connected may be missing candidates trickled
   * meanwhile, so restart ICE rather than wait for it to fail.
   */
  resendOffer(): void {
    if (this.closed) return;
    if (this.pc.signalingState === "have-local-offer") this.sendDescription();
    else if (this.pc.signalingState === "stable" && this.state !== "connected") this.restartIce();
  }

  /** A new reliable channel on the existing connection. No renegotiation once the first one exists. */
  openChannel(label: string): RTCDataChannel | null {
    if (this.closed) return null;
    try {
      return this.pc.createDataChannel(label, { ordered: true });
    } catch {
      return null;
    }
  }

  /** Largest message the remote end accepts, or 0 when unknown. */
  get maxMessageSize(): number {
    return this.pc.sctp?.maxMessageSize ?? 0;
  }

  private firstRemoteDone: () => void = () => undefined;
  private readonly firstRemote = new Promise<void>((resolve) => (this.firstRemoteDone = resolve));

  /**
   * Resolves once the first remote description is applied, or after `ms`.
   * The polite side waits on this before adding its own tracks: Chromium can leave a brand-new
   * connection unable to gather ICE candidates when its very first offer is rolled back by a
   * colliding remote offer, so we avoid that collision instead of resolving it.
   */
  firstRemoteDescription(ms: number): Promise<void> {
    return Promise.race([this.firstRemote, new Promise<void>((resolve) => setTimeout(resolve, ms))]);
  }

  get state(): RTCPeerConnectionState {
    return this.pc.connectionState;
  }

  /** Fresh TURN credentials for later ICE gathering and restarts; the current path keeps running. */
  setIceServers(iceServers: RTCIceServer[]): void {
    if (this.closed) return;
    try {
      this.pc.setConfiguration({ ...this.pc.getConfiguration(), iceServers });
    } catch (err) {
      console.warn(`[${this.remoteId}] couldn't update ICE servers`, err);
    }
  }

  restartIce(): void {
    if (this.closed) return;
    this.iceRestarts++;
    this.pc.restartIce();
  }

  private inbox: Promise<void> = Promise.resolve();

  /** Handle signaling messages strictly in arrival order. */
  receive(data: SignalData): void {
    this.inbox = this.inbox
      .then(() => (this.closed ? undefined : this.handleSignal(data)))
      .catch((err: unknown) => console.warn(`[${this.remoteId}] signaling error`, err));
  }

  private async handleSignal(data: SignalData): Promise<void> {
    const pc = this.pc;
    if (data.description) {
      const description = data.description;
      const readyForOffer = !this.makingOffer && (pc.signalingState === "stable" || this.settingRemoteAnswer);
      const collision = description.type === "offer" && !readyForOffer;
      this.ignoreOffer = !this.polite && collision;
      if (this.ignoreOffer) return;
      this.settingRemoteAnswer = description.type === "answer";
      // The receiver's fmtp tells the sender how to encode: ask for stereo, 128 kbps Opus with FEC.
      const sdp = description.sdp === undefined ? undefined : mungeOpus(description.sdp);
      try {
        await pc.setRemoteDescription({ type: description.type, ...(sdp === undefined ? {} : { sdp }) });
      } finally {
        this.settingRemoteAnswer = false;
      }
      if (description.type === "offer") {
        await pc.setLocalDescription();
        this.sendDescription();
      }
      this.firstRemoteDone();
    } else if (data.candidate) {
      try {
        await pc.addIceCandidate(data.candidate);
      } catch (err) {
        if (!this.ignoreOffer) console.warn(`[${this.remoteId}] addIceCandidate failed`, err);
      }
    }
  }

  /** Start sending a track. Triggers renegotiation. */
  addTrack(track: MediaStreamTrack, stream: MediaStream, options: SendOptions): RTCRtpTransceiver {
    const encoding: RTCRtpEncodingParameters = { active: options.active ?? true, maxBitrate: options.maxBitrate, priority: "high", networkPriority: "high" };
    if (options.maxFramerate !== undefined) encoding.maxFramerate = options.maxFramerate;
    const transceiver = this.pc.addTransceiver(track, { direction: "sendonly", streams: [stream], sendEncodings: [encoding] });
    if (track.kind === "video") setVideoCodecPreferences(transceiver);
    const entry = { transceiver, options };
    this.outgoing.add(entry);
    void this.applySendParameters();
    return transceiver;
  }

  /** Change how a track is sent (a new share preset, paused or not) without renegotiating. */
  setSendOptions(transceiver: RTCRtpTransceiver, options: SendOptions): void {
    for (const entry of this.outgoing) if (entry.transceiver === transceiver) entry.options = options;
    void this.applySendParameters();
  }

  /** Stop sending a track for good. Triggers renegotiation; the m-line is recycled later. */
  removeTrack(transceiver: RTCRtpTransceiver): void {
    for (const entry of this.outgoing) if (entry.transceiver === transceiver) this.outgoing.delete(entry);
    if (this.closed || transceiver.currentDirection === "stopped") return;
    try {
      transceiver.stop();
    } catch {
      // Already stopped by a remote rejection.
    }
  }

  private sendParams: Promise<void> = Promise.resolve();
  /**
   * Make sure active, bitrate, framerate and degradation preference stick (some browsers reset them on
   * negotiation). One update at a time per link: overlapping getParameters/setParameters on a
   * sender reject, which would leave the old bitrate in place. Each run reads the options fresh.
   */
  private applySendParameters(): Promise<void> {
    this.sendParams = this.sendParams.then(() => this.applySendParametersNow(), () => this.applySendParametersNow());
    return this.sendParams;
  }

  private async applySendParametersNow(): Promise<void> {
    if (this.closed) return;
    for (const entry of this.outgoing) {
      const { transceiver, options } = entry;
      const sender = transceiver.sender;
      if (!sender.track || transceiver.currentDirection === "stopped") continue;
      const params = nextSendParameters(sender, options);
      if (!params) continue;
      try {
        await sender.setParameters(params);
      } catch {
        if (this.closed) return;
        if (!this.outgoing.has(entry)) continue;
        // A rejected update can consume its transaction. Retry with fresh parameters and omit the
        // degradation preference, which some browsers reject.
        try {
          const retry = nextSendParameters(sender, entry.options, true);
          if (retry) await sender.setParameters(retry);
        } catch (err) {
          console.warn(`[${this.remoteId}] setParameters failed`, err);
        }
      }
    }
  }

  private sendDescription(): void {
    const d = this.pc.localDescription;
    if (d) this.events.signal({ description: { type: d.type, sdp: d.sdp } });
  }

  close(): void {
    this.closed = true;
    if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
    this.pc.onnegotiationneeded = null;
    this.pc.onicecandidate = null;
    this.pc.ontrack = null;
    this.pc.onicecandidateerror = null;
    this.pc.onconnectionstatechange = null;
    this.pc.onsignalingstatechange = null;
    this.pc.ondatachannel = null;
    this.pc.close();
  }
}

function nextSendParameters(sender: RTCRtpSender, options: SendOptions, omitDegradation = false): RTCRtpSendParameters | undefined {
  const params = sender.getParameters() as RTCRtpSendParameters & { degradationPreference?: DegradationPreference };
  if (!params.encodings?.length) return;
  let changed = false;
  const active = options.active ?? true;
  for (const enc of params.encodings) {
    if (enc.active !== active) {
      enc.active = active;
      changed = true;
    }
    if (enc.maxBitrate !== options.maxBitrate) {
      enc.maxBitrate = options.maxBitrate;
      changed = true;
    }
    if (options.maxFramerate !== undefined && enc.maxFramerate !== options.maxFramerate) {
      enc.maxFramerate = options.maxFramerate;
      changed = true;
    }
  }
  if (omitDegradation) delete params.degradationPreference;
  else if (options.degradation && params.degradationPreference !== options.degradation) {
    params.degradationPreference = options.degradation;
    changed = true;
  }
  return changed ? params : undefined;
}
