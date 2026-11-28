// Capturing local media: microphone, screen, and extra audio sources for a share.

import { sortVideoCodecs } from "../../shared/sdp.ts";
import type { SharePreset } from "./presets.ts";

/** Voice gets the browser's echo/noise/gain processing; `raw` (a game or system-audio source) gets none, in stereo. */
export function micConstraints(deviceId: string | null, raw: boolean): MediaTrackConstraints {
  const processing = !raw;
  return {
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    echoCancellation: processing,
    noiseSuppression: processing,
    autoGainControl: processing,
    channelCount: raw ? { ideal: 2 } : { ideal: 1 },
    sampleRate: { ideal: 48_000 },
  };
}

/** With `fallback`, a chosen mic that's gone or busy gives way to the default one. */
export async function getMic(deviceId: string | null, { fallback = true }: { fallback?: boolean } = {}): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: micConstraints(deviceId, false), video: false });
  } catch (err) {
    if (fallback && deviceId && err instanceof DOMException && ["OverconstrainedError", "NotFoundError", "NotReadableError"].includes(err.name)) {
      return navigator.mediaDevices.getUserMedia({ audio: micConstraints(null, false), video: false });
    }
    throw err;
  }
}

const MIC_KEY = "streamroom:mic";

/** The microphone last picked by name. Its id can change between visits, so its label is kept too. */
export interface SavedMic {
  id: string;
  label: string;
}

export function savedMic(): SavedMic | null {
  try {
    const saved = JSON.parse(localStorage.getItem(MIC_KEY) ?? "null") as Partial<SavedMic> | null;
    return typeof saved?.id === "string" && saved.id !== "" ? { id: saved.id, label: typeof saved.label === "string" ? saved.label : "" } : null;
  } catch {
    return null;
  }
}

export function saveMic(mic: SavedMic): void {
  try { localStorage.setItem(MIC_KEY, JSON.stringify(mic)); } catch { /* Storage is optional. */ }
}

/** The saved mic among these devices: by id, or by label when the browser has given it a new id. */
export function findSavedMic(devices: Pick<MediaDeviceInfo, "deviceId" | "label">[], saved: SavedMic | null): string | null {
  if (!saved) return null;
  return (devices.find((d) => d.deviceId === saved.id) ?? devices.find((d) => saved.label !== "" && d.label === saved.label))?.deviceId ?? null;
}

export async function listMics(): Promise<MediaDeviceInfo[]> {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === "audioinput" && d.deviceId !== "");
}

/** Browsers that can play a page's audio on a chosen output device (Chrome, Edge, Vivaldi...). */
export function canPickSpeaker(): boolean {
  return typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;
}

type Output = Pick<MediaDeviceInfo, "deviceId" | "label" | "groupId">;

/** Chrome lists the system default and communications devices again under these alias ids. */
const isAlias = (d: Output) => d.deviceId === "default" || d.deviceId === "communications";

/**
 * The real device behind an alias. Its label carries a localized prefix ("Default - ", "Par défaut - ").
 * Labels first: two outputs of one sound card (speakers and headphones) can share a groupId.
 */
function aliased(alias: Output | undefined, devices: Output[]): Output | undefined {
  if (!alias) return undefined;
  return devices.find((d) => d.label !== "" && alias.label.endsWith(d.label))
    ?? devices.find((d) => d.groupId !== "" && d.groupId === alias.groupId);
}

/** Output devices, without Chrome's "default"/"communications" aliases (those are listed separately). */
export async function listSpeakers(): Promise<{ defaultLabel: string; devices: MediaDeviceInfo[] }> {
  const outputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audiooutput" && d.deviceId !== "");
  const devices = outputs.filter((d) => !isAlias(d));
  const fallback = outputs.find((d) => d.deviceId === "default");
  return { defaultLabel: aliased(fallback, devices)?.label ?? fallback?.label ?? "", devices };
}

/**
 * Audio enhancers and mixers that take every app's sound and play it again from their own program.
 * System-audio capture can only leave out the browser's own sound, so a call played through one of
 * these gets captured and friends hear themselves.
 */
export function replayerName(label: string): string | null {
  const known: [RegExp, string][] = [
    [/fxsound/i, "FxSound"],
    [/voicemeeter|vb-audio/i, "Voicemeeter"],
    [/sonar/i, "SteelSeries Sonar"],
    [/nahimic/i, "Nahimic"],
    [/boom ?3d/i, "Boom 3D"],
  ];
  return known.find(([re]) => re.test(label))?.[1] ?? null;
}

/**
 * When the system default output is a replayer like FxSound, the device the call should play on
 * instead: the communications device if it's a real one, else the only real device there is.
 * `deviceId` is null when several devices could be the user's headphones and none stands out.
 */
export function speakerBehindReplayer(outputs: readonly (Output & { kind?: string })[]): { replayer: string; deviceId: string | null; label: string } | null {
  const speakers = outputs.filter((d) => (d.kind ?? "audiooutput") === "audiooutput" && d.deviceId !== "");
  const replayer = replayerName(speakers.find((d) => d.deviceId === "default")?.label ?? "");
  if (!replayer) return null;
  const real = speakers.filter((d) => !isAlias(d) && !replayerName(d.label));
  const comms = aliased(speakers.find((d) => d.deviceId === "communications"), real);
  const pick = comms ?? (real.length === 1 ? real[0] : undefined);
  return { replayer, deviceId: pick?.deviceId ?? null, label: pick?.label ?? "" };
}

/**
 * True when a screen share's system audio also records this page's own playback (the call), so
 * friends would hear themselves: the browser didn't apply restrictOwnAudio (Linux, Firefox, older
 * Chrome). A tab share only carries that tab's sound, so it never does.
 */
export function capturesCallAudio(stream: MediaStream): boolean {
  const audio = stream.getAudioTracks()[0];
  if (!audio) return false;
  const surface = (stream.getVideoTracks()[0]?.getSettings() as { displaySurface?: string } | undefined)?.displaySurface;
  if (surface === "browser") return false;
  const applied = (audio.getSettings() as { restrictOwnAudio?: boolean }).restrictOwnAudio;
  if (applied !== undefined) return !applied;
  return !(navigator.mediaDevices.getSupportedConstraints() as { restrictOwnAudio?: boolean }).restrictOwnAudio;
}

export async function getScreen(preset: SharePreset): Promise<MediaStream> {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: {
      // Open the picker on "Entire screen": the only tab where Chrome offers system audio.
      ...({ displaySurface: "monitor" } as object),
      width: { max: preset.width },
      height: { max: preset.height },
      frameRate: { ideal: preset.frameRate, max: preset.frameRate },
    },
    // System/tab audio when the browser offers it. Turn off processing so music survives.
    // restrictOwnAudio: system-audio capture skips this page's own playback (the call), so friends
    // don't hear themselves echoed back. Chrome-based browsers on Windows/macOS; ignored elsewhere.
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: 2 },
      ...({ restrictOwnAudio: true } as object),
    },
    // Chrome hints; unknown keys are ignored elsewhere.
    ...({ systemAudio: "include", selfBrowserSurface: "exclude", surfaceSwitching: "include" } as object),
  } as DisplayMediaStreamOptions);
  const video = stream.getVideoTracks()[0];
  if (video) video.contentHint = preset.contentHint;
  for (const audio of stream.getAudioTracks()) audio.contentHint = "music";
  return stream;
}

/** Codec list for screen share video in our preference order, limited to what this browser can send. */
export function preferredVideoCodecs(): RTCRtpCodec[] | null {
  const recv = typeof RTCRtpReceiver !== "undefined" ? RTCRtpReceiver.getCapabilities?.("video") : null;
  if (!recv) return null;
  const send = RTCRtpSender.getCapabilities?.("video");
  const sendable = new Set(send?.codecs.map((c) => c.mimeType.toLowerCase()) ?? []);
  const codecs = send ? recv.codecs.filter((c) => sendable.has(c.mimeType.toLowerCase())) : recv.codecs;
  return sortVideoCodecs(codecs.length > 0 ? codecs : recv.codecs);
}

export function setVideoCodecPreferences(transceiver: RTCRtpTransceiver): void {
  if (typeof transceiver.setCodecPreferences !== "function") return;
  const codecs = preferredVideoCodecs();
  if (!codecs) return;
  try {
    transceiver.setCodecPreferences(codecs);
  } catch (err) {
    console.warn("setCodecPreferences failed; using browser defaults", err);
  }
}
