import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Call, retainFileCards, savedVolumes } from "../src/web/rtc/call.ts";
import type { ChatEntry, ClientMessage, FileId, FileMeta, MemberId, RoomId } from "../src/shared/protocol.ts";
import type { SignalingEvents } from "../src/web/rtc/signaling.ts";
import * as Y from "yjs";
import { fromBase64, toBase64 } from "../src/shared/board.ts";
const signal = vi.hoisted(() => ({ events: null as SignalingEvents | null, sent: [] as ClientMessage[] }));
vi.mock("../src/web/rtc/signaling.ts", () => ({ Signaling: class {
  open = true;
  constructor(_: string, events: SignalingEvents) { signal.events = events; }
  send(msg: ClientMessage) { signal.sent.push(msg); }
  connect() {}
  close() {}
} }));
vi.mock("../src/web/rtc/audio.ts", () => ({ AudioEngine: class { deafened = false; resume() {} setDeafened(on: boolean) { this.deafened = on; } stop() {} setVolume() {} play() {} close() {} meter() { return { level: () => 0.99, instant: () => talkLevel.value, dispose() {} }; } } }));
const talkLevel = vi.hoisted(() => ({ value: 0 }));
const cues = vi.hoisted(() => [] as string[]);
vi.mock("../src/web/rtc/cues.ts", () => ({ Cues: class { prepare() {} play(cue: string) { cues.push(cue); } } }));
const capture = vi.hoisted(() => ({ resolve: null as ((s: MediaStream) => void) | null, reject: null as ((e: unknown) => void) | null, asked: [] as (string | null)[], fallback: [] as boolean[] }));
vi.mock("../src/web/rtc/media.ts", async (real) => ({
  ...(await real<typeof import("../src/web/rtc/media.ts")>()),
  getMic: (deviceId: string | null, opts?: { fallback?: boolean }) => new Promise<MediaStream>((resolve, reject) => { capture.asked.push(deviceId); capture.fallback.push(opts?.fallback ?? true); capture.resolve = resolve; capture.reject = reject; }),
  getScreen: () => new Promise<MediaStream>((resolve) => { capture.resolve = resolve; }),
}));
vi.mock("../src/web/rtc/denoise.ts", () => ({ Voice: class {
  canFilter = false;
  ended: (() => void) | null = null;
  disposed = false;
  readonly monitor: MediaStream;
  constructor(readonly stream: MediaStream) { this.monitor = stream; }
  get label() { return (this.stream.getAudioTracks()[0] as unknown as { label?: string } | undefined)?.label ?? ""; }
  setFiltered() { return Promise.resolve(); }
  watchEnded(then: () => void) { this.ended = then; }
  dispose() { this.disposed = true; }
} }));
const member = "sender0001" as MemberId;
const meta: FileMeta = { id: "AAAAAAAAAAAAAAAA" as FileId, name:"f.bin",size:64,mime:"" };
beforeEach(() => { vi.stubGlobal("location", {protocol:"http:",host:"localhost"}); signal.sent = []; cues.length = 0; });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
function setup() {
  const call = new Call("AAAAAAAAAAAAAAAAAAAAAA" as RoomId, {relayOnly:false});
  signal.events!.message({t:"joined",you:member,resume:"token",chat: [], board: "AAA=", boardEpoch: "epoch", boardGeneration: 0, boardSettled: null,room:{hostId:member,locked:false,members:[]}});
  return call;
}
it("confirms text only on echo and leaves rejected text available to the composer", async () => {
  const call = setup();
  const rejected = call.sendChat("keep this draft");
  signal.events!.message({t:"error",code:"slow_down",message:"slow"});
  expect(await rejected).toBe(false);
  const accepted = call.sendChat("hello");
  signal.events!.message({t:"chat",entry:{seq:1,from:member,name:"Sender",at:1,body:{kind:"text",text:"hello"}}});
  expect(await accepted).toBe(true);
});
it("removes a rate-limited offer, and hands back every file refused after a partial batch", () => {
  const call = setup();
  call.shareFiles([new File(["hello"],"hello.txt")]);
  signal.events!.message({t:"error",code:"slow_down",message:"slow"});
  expect(call.view.transfers.offered.size).toBe(0);
  const files = Array.from({length:12}, (_,i) => new File(["hello"],`f${i}.txt`));
  const kept = call.shareFiles(files);
  expect(kept.map((f) => f.name)).toEqual(["f8.txt", "f9.txt", "f10.txt", "f11.txt"]);
  expect(call.view.transfers.offered.size).toBe(8);
  expect(call.view.notice).toContain("4 files were not shared yet");
});
it("keeps a file it can't send at all out of the retry list", () => {
  const call = setup();
  const kept = call.shareFiles([new File([], "empty.txt")]);
  expect(kept).toEqual([]);
  expect(call.view.notice).toContain("empty.txt is empty.");
});
it("reports messages with no visible content", async () => {
  const call = setup();
  expect(await call.sendChat("\u200b")).toBe(false);
  expect(call.view.notice).toContain("visible text");
  expect(signal.sent).toHaveLength(0);
});
it("keeps retained download cards across history replacement and the 500-entry cap", () => {
  const card: ChatEntry = {seq:1,from:member,name:"Sender",at:1,body:{kind:"file",file:meta}};
  const view = {incoming:new Map([[`${member}/${meta.id}`, {phase:"done" as const,blob:new Blob()}]]),outgoing:new Map(),offered:new Set<FileId>()};
  expect(retainFileCards([card], [], view)).toEqual([card]);
  const history = [card, ...Array.from({length:500}, (_,i):ChatEntry => ({...card,seq:i+2,body:{kind:"text",text:"hello"}}))];
  expect(retainFileCards(history, history, view)).toHaveLength(501);
  expect(retainFileCards(history, history, view)[0]).toEqual(card);
  view.incoming.clear();
  expect(retainFileCards(history, history, view)).toHaveLength(500);
});

it("keeps your own shared file's card past the 500-entry cap until you stop sharing", () => {
  const card: ChatEntry = {seq:1,from:"me0000001" as MemberId,name:"Me",at:1,body:{kind:"file",file:meta}};
  const view = {incoming:new Map(),outgoing:new Map(),offered:new Set<FileId>([meta.id])};
  const history = [card, ...Array.from({length:500}, (_,i):ChatEntry => ({...card,seq:i+2,body:{kind:"text",text:"hello"}}))];
  expect(retainFileCards(history, history, view)[0]).toEqual(card);
  view.offered.clear();
  expect(retainFileCards(history, history, view)).toHaveLength(500);
});

it.each(["bad_request", "not_joined"] as const)("settles %s before accepting the next echo", async (code) => {
  const call = setup();
  const refused = call.sendChat("first");
  signal.events!.message({t:"error",code,message:"refused"});
  const result = vi.fn();
  void refused.then(result);
  await Promise.resolve();
  expect(result).toHaveBeenCalledWith(false);
  const next = call.sendChat("next");
  signal.events!.message({t:"chat",entry:{seq:1,from:member,name:"Sender",at:1,body:{kind:"text",text:"first"}}});
  const nextResult = vi.fn();
  void next.then(nextResult);
  await Promise.resolve();
  expect(nextResult).not.toHaveBeenCalled();
  signal.events!.message({t:"chat",entry:{seq:2,from:member,name:"Sender",at:1,body:{kind:"text",text:"next"}}});
  expect(await next).toBe(true);
});
it("bounds a missing echo without inviting an automatic resend", async () => {
  vi.useFakeTimers();
  const call = setup();
  const sent = call.sendChat("uncertain");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await sent).toBe(true);
  expect(call.view.notice).toContain("history");
});
it.each([true, false])("reconciles a dropped send against rejoin history, accepted=%s", async (accepted) => {
  const call = setup();
  const sent = call.sendChat("during drop");
  signal.events!.drop();
  signal.events!.message({t:"joined",you:"sender0002" as MemberId,resume:"token",board:"AAA=",boardEpoch:"epoch",boardGeneration:0,boardSettled:null,chat:accepted ? [{seq:1,from:member,name:"Sender",at:1,body:{kind:"text",text:"during drop"}}] : [],room:{hostId:member,locked:false,members:[]}});
  expect(await sent).toBe(accepted);
});
it("confirms the first message in a rebuilt room even when a kept file card has a higher seq", async () => {
  const call = setup();
  const card: ChatEntry = {seq:5,from:"friend0001" as MemberId,name:"Friend",at:1,body:{kind:"file",file:meta}};
  signal.events!.message({t:"chat",entry:card});
  call.download(card);
  // The room emptied and was created again, so its seqs start over.
  signal.events!.message({t:"joined",you:"sender0002" as MemberId,resume:"token",board:"AAA=",boardEpoch:"epoch",boardGeneration:0,boardSettled:null,chat:[],room:{hostId:"sender0002" as MemberId,locked:false,members:[]}});
  expect(call.view.chat).toEqual([card]);
  const sent = call.sendChat("hi");
  signal.events!.message({t:"chat",entry:{seq:1,from:"sender0002" as MemberId,name:"Sender",at:2,body:{kind:"text",text:"hi"}}});
  expect(await Promise.race([sent, new Promise((r) => setTimeout(() => r("pending"), 20))])).toBe(true);
});
it("keeps a pending message when the error answers a lock request", async () => {
  const call = setup();
  const sent = call.sendChat("still on its way");
  signal.events!.message({t:"error",code:"not_host",message:"Only the host can lock the room."});
  signal.events!.message({t:"chat",entry:{seq:1,from:member,name:"Sender",at:1,body:{kind:"text",text:"still on its way"}}});
  expect(await sent).toBe(true);
});
it("chimes when a friend arrives or leaves, and stays quiet when they blip back", async () => {
  vi.useFakeTimers();
  setup();
  const friend = (id: string) => ({ id: id as MemberId, name: "Dana", state: { muted: false, hasMic: false, share: null } });
  vi.stubGlobal("RTCPeerConnection", class { addEventListener() {} createDataChannel() { return { addEventListener() {} }; } close() {} getTransceivers() { return []; } });
  signal.events!.message({t:"member-joined",member:friend("friend0001")});
  expect(cues).toEqual(["join"]);
  // A blip: left, then back under a new id moments later.
  signal.events!.message({t:"member-left",id:"friend0001" as MemberId});
  signal.events!.message({t:"member-joined",member:friend("friend0002")});
  await vi.advanceTimersByTimeAsync(5000);
  expect(cues).toEqual(["join"]);
  signal.events!.message({t:"member-left",id:"friend0002" as MemberId});
  await vi.advanceTimersByTimeAsync(2000);
  expect(cues).toEqual(["join"]);
  await vi.advanceTimersByTimeAsync(1500);
  expect(cues).toEqual(["join", "leave"]);
});
it.each(["mic", "screen"] as const)("stops a %s that finishes opening after you left", async (kind) => {
  vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {} } });
  const call = setup();
  capture.resolve = null;
  const opening = kind === "mic" ? call.enableMic() : call.startShare("text");
  // The picker or permission prompt is open when Leave is pressed.
  await vi.waitFor(() => expect(capture.resolve).not.toBeNull());
  call.leave();
  const track = { stop: vi.fn(), kind: kind === "mic" ? "audio" : "video" };
  capture.resolve!({ getTracks: () => [track], getAudioTracks: () => [], getVideoTracks: () => [] } as unknown as MediaStream);
  await opening;
  expect(track.stop).toHaveBeenCalled();
  expect(call.view.localScreen).toBeNull();
  expect(call.view.self.hasMic).toBe(false);
});
it("counts chat that arrives while the tab is hidden, even with the panel open", () => {
  vi.stubGlobal("document", { hidden: true });
  const call = setup();
  call.setChatOpen(true);
  signal.events!.message({t:"chat",entry:{seq:1,from:"friend0001" as MemberId,name:"Friend",at:1,body:{kind:"text",text:"gg"}}});
  signal.events!.message({t:"chat",entry:{seq:2,from:"friend0001" as MemberId,name:"Friend",at:1,body:{kind:"text",text:"again"}}});
  expect(call.view.unread).toBe(2);
  expect(cues).toEqual(["chat"]); // One tone for the burst.
  call.setChatOpen(true); // Back on the tab.
  expect(call.view.unread).toBe(0);
});
it("ignores saved volumes that aren't levels", () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
  store.set("streamroom:volume:dana", JSON.stringify({ voice: 0.4, share: 0 }));
  expect(savedVolumes(" Dana ")).toEqual({ voice: 0.4, share: 0 });
  store.set("streamroom:volume:dana", JSON.stringify({ voice: -1, share: "loud" }));
  expect(savedVolumes("Dana")).toEqual({ voice: 1, share: 1 });
  store.set("streamroom:volume:dana", "{not json");
  expect(savedVolumes("Dana")).toEqual({ voice: 1, share: 1 });
});
it("keeps a stopped share's last audio at the share volume", () => {
  const played: Record<string, number> = {};
  const call = setup();
  vi.stubGlobal("RTCPeerConnection", class { addEventListener() {} createDataChannel() { return { addEventListener() {} }; } close() {} getTransceivers() { return []; } });
  const state = { muted: false, hasMic: true, share: { streamId: "game", preset: "text" as const, hasAudio: true } };
  signal.events!.message({t:"member-joined",member:{ id: "friend0001" as MemberId, name: "Dana", state }});
  const internals = call as unknown as { remotes: Map<string, { streams: Map<string, MediaStream> }>; audio: { setVolume(key: string, v: number): void } };
  internals.audio.setVolume = (key, v) => { played[key] = v; };
  internals.remotes.get("friend0001")!.streams.set("game", {} as MediaStream).set("voice", {} as MediaStream);
  call.setShareVolume("friend0001" as MemberId, 0);
  expect(played).toEqual({ "friend0001/game": 0, "friend0001/voice": 1 });
  // The share stops; its last audio is still draining.
  signal.events!.message({t:"member-state",id:"friend0001" as MemberId,state:{...state,share:null}});
  expect(played["friend0001/game"]).toBe(0);
});
it.each([[404, "gone"], [200, "reconnecting"]] as const)("after two drops, a %s from the room check leaves the call %s", async (status, phase) => {
  vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {} } });
  vi.stubGlobal("fetch", vi.fn(async () => ({ status })));
  const call = setup();
  signal.events!.drop();
  expect(fetch).not.toHaveBeenCalled();
  signal.events!.drop();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(call.view.phase).toBe(phase));
});
it("applies mic picks in the order they were made, so the last pick stays", async () => {
  vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {} } });
  capture.asked = [];
  const call = setup();
  const mic = (deviceId: string) => {
    const track = { enabled: true, kind: "audio", stop() {}, getSettings: () => ({ deviceId }) };
    return { getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [] } as unknown as MediaStream;
  };
  const first = call.switchMic("A");
  const second = call.switchMic("B");
  await Promise.resolve();
  // B waits for A, so a slow A can't land after B.
  expect(capture.asked).toEqual(["A"]);
  capture.resolve!(mic("A"));
  await first;
  await vi.waitFor(() => expect(capture.asked).toEqual(["A", "B"]));
  capture.resolve!(mic("B"));
  await second;
  expect(call.view.micDeviceId).toBe("B");
  expect(call.view.self.hasMic).toBe(true);
});
const fakeMic = (deviceId: string, label = "") => {
  const track = { enabled: true, kind: "audio", label, stop() {}, getSettings: () => ({ deviceId }) };
  return { getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [] } as unknown as MediaStream;
};
function joinWithMic() {
  vi.stubGlobal("navigator", { mediaDevices: { addEventListener() {}, removeEventListener() {} } });
  const call = setup();
  call.join("Ada", fakeMic("A", "Headset"), "A");
  return call;
}
it("nudges once per mute when you talk while muted, and never while deafened", () => {
  vi.useFakeTimers();
  const call = joinWithMic();
  // Silence on mute (the speaking ring's slow fade doesn't count): nothing.
  call.setMuted(true);
  vi.advanceTimersByTime(3000);
  expect(call.view.mutedTalking).toBe(false);
  call.setMuted(false);
  talkLevel.value = 0.9;
  // Talking while unmuted is just talking.
  vi.advanceTimersByTime(3000);
  expect(call.view.mutedTalking).toBe(false);
  call.setMuted(true);
  vi.advanceTimersByTime(700);
  expect(call.view.mutedTalking).toBe(false);
  vi.advanceTimersByTime(200);
  expect(call.view.mutedTalking).toBe(true);
  // It goes away by itself, and doesn't come back during the same mute.
  vi.advanceTimersByTime(6000);
  expect(call.view.mutedTalking).toBe(false);
  // Other changes to your state (a share starting, say) are still the same mute.
  (call as unknown as { broadcastState(): void }).broadcastState();
  for (let i = 0; i < 10; i++) {
    vi.advanceTimersByTime(1000);
    expect(call.view.mutedTalking).toBe(false);
  }
  // Unmuting clears it; a new mute can nudge again.
  call.setMuted(false);
  call.setMuted(true);
  vi.advanceTimersByTime(1000);
  expect(call.view.mutedTalking).toBe(true);
  call.setMuted(false);
  expect(call.view.mutedTalking).toBe(false);
  // Deafened is a choice to be away: no nudge.
  call.setDeafened(true);
  vi.advanceTimersByTime(3000);
  expect(call.view.mutedTalking).toBe(false);
  talkLevel.value = 0;
  call.leave();
});
it("moves to another mic when yours is unplugged, and keeps the one you picked for next time", async () => {
  capture.asked = [];
  const call = joinWithMic();
  const voice = (call as unknown as { voice: { ended: (() => void) | null } }).voice;
  voice.ended!();
  await vi.waitFor(() => expect(capture.asked).toEqual([null]));
  capture.resolve!(fakeMic("B", "Laptop mic"));
  await vi.waitFor(() => expect(call.view.notice).toBe("Your microphone disconnected. Switched to Laptop mic."));
  expect(call.view.self.hasMic).toBe(true);
  expect(call.view.micDeviceId).toBe("B");
  call.leave();
});
it("says so when your mic is unplugged and there's no other one", async () => {
  capture.asked = [];
  const call = joinWithMic();
  const voice = (call as unknown as { voice: { ended: (() => void) | null } }).voice;
  voice.ended!();
  await vi.waitFor(() => expect(capture.asked).toEqual([null]));
  capture.reject!(new DOMException("No mic", "NotFoundError"));
  await vi.waitFor(() => expect(call.view.notice).toBe("Your microphone disconnected. Plug it back in, then choose Turn on mic."));
  expect(call.view.self.hasMic).toBe(false);
  // Its processing stops, but it stays in place for Turn on mic to swap a new one in.
  expect(voice).toMatchObject({ disposed: true });
  expect((call as unknown as { voice: unknown }).voice).toBe(voice);
  const lastState = signal.sent.filter((m) => m.t === "state").at(-1) as { state: { hasMic: boolean } };
  expect(lastState.state.hasMic).toBe(false);
  call.leave();
});
it("an unplug skipped for a newer pick doesn't count toward giving up", async () => {
  capture.asked = [];
  const call = joinWithMic();
  const voiceOf = () => (call as unknown as { voice: { ended: () => void } }).voice;
  // Two picks, each with the mic it replaces dropping meanwhile: both unplugs are skipped.
  for (const id of ["B", "C"]) {
    const old = voiceOf();
    const pick = call.switchMic(id);
    await vi.waitFor(() => expect(capture.asked.at(-1)).toBe(id));
    old.ended();
    capture.resolve!(fakeMic(id, id));
    await pick;
  }
  // So a real unplug now still recovers.
  voiceOf().ended();
  await vi.waitFor(() => expect(capture.asked).toEqual(["B", "C", null]));
  capture.resolve!(fakeMic("D", "Laptop mic"));
  await vi.waitFor(() => expect(call.view.notice).toBe("Your microphone disconnected. Switched to Laptop mic."));
  call.leave();
});
it("a mic picked while the old one is unplugged stays; the unplug doesn't override it", async () => {
  capture.asked = [];
  const call = joinWithMic();
  const voice = (call as unknown as { voice: { ended: (() => void) | null } }).voice;
  const pick = call.switchMic("B");
  await vi.waitFor(() => expect(capture.asked).toEqual(["B"]));
  voice.ended!();
  capture.resolve!(fakeMic("B", "USB mic"));
  await pick;
  await Promise.resolve();
  await Promise.resolve();
  expect(capture.asked).toEqual(["B"]);
  expect(call.view.micDeviceId).toBe("B");
  expect(call.view.notice).toBe(null);
  call.leave();
});
it("a mic picked in the call must open as itself: a busy one fails instead of standing in the default", async () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
  capture.asked = [];
  capture.fallback = [];
  const call = joinWithMic();
  const pick = call.switchMic("X");
  await vi.waitFor(() => expect(capture.asked).toEqual(["X"]));
  expect(capture.fallback).toEqual([false]);
  capture.reject!(new DOMException("Busy", "NotReadableError"));
  await expect(pick).rejects.toThrow("Busy");
  expect(store.has("streamroom:mic")).toBe(false);
  expect(call.view.micDeviceId).toBe("A");
  call.leave();
});
it("gives up on a mic that keeps dropping, instead of recovering in a loop", async () => {
  capture.asked = [];
  const call = joinWithMic();
  (call as unknown as { voice: { ended: () => void } }).voice.ended();
  await vi.waitFor(() => expect(capture.asked).toEqual([null]));
  capture.resolve!(fakeMic("B", "Laptop mic"));
  await vi.waitFor(() => expect(call.view.micDeviceId).toBe("B"));
  // One quick drop more is allowed (a Bluetooth headset reconnecting)...
  (call as unknown as { voice: { ended: () => void } }).voice.ended();
  await vi.waitFor(() => expect(capture.asked).toEqual([null, null]));
  capture.resolve!(fakeMic("C", "Webcam mic"));
  await vi.waitFor(() => expect(call.view.notice).toBe("Your microphone disconnected. Switched to Webcam mic."));
  // ...a third isn't.
  (call as unknown as { voice: { ended: () => void } }).voice.ended();
  await vi.waitFor(() => expect(call.view.self.hasMic).toBe(false));
  expect(capture.asked).toEqual([null, null]);
  expect(call.view.notice).toBe("Your microphone disconnected. Plug it back in, then choose Turn on mic.");
  // Turning it back on clears that notice.
  const on = call.enableMic();
  await vi.waitFor(() => expect(capture.asked).toEqual([null, null, "C"]));
  capture.resolve!(fakeMic("C", "Webcam mic"));
  await on;
  expect(call.view.self.hasMic).toBe(true);
  expect(call.view.notice).toBe(null);
  // And starts a fresh count: the next drop recovers again.
  (call as unknown as { voice: { ended: () => void } }).voice.ended();
  await vi.waitFor(() => expect(capture.asked).toEqual([null, null, "C", null]));
  capture.resolve!(fakeMic("D", "Laptop mic"));
  await vi.waitFor(() => expect(call.view.notice).toBe("Your microphone disconnected. Switched to Laptop mic."));
  call.leave();
});
it("hands the new mic to a friend who connected while it was being swapped in", async () => {
  capture.asked = [];
  const call = joinWithMic();
  const oldTrack = (call as unknown as { mic: MediaStream }).mic.getAudioTracks()[0];
  const sender = (track: unknown, onReplace?: Promise<void>) => {
    const s = { track, replaced: [] as unknown[], replaceTrack(t: unknown) { s.replaced.push(t); s.track = t; return onReplace ?? Promise.resolve(); } };
    return { mic: { sender: s }, screen: [], screenAudio: null };
  };
  let release!: () => void;
  const slow = sender(oldTrack, new Promise<void>((r) => { release = r; }));
  const senders = (call as unknown as { senders: Map<object, unknown> }).senders;
  senders.set({}, slow);
  const pick = call.switchMic("B");
  await vi.waitFor(() => expect(capture.asked).toEqual(["B"]));
  const next = fakeMic("B", "USB mic");
  capture.resolve!(next);
  await vi.waitFor(() => expect(slow.mic.sender.replaced).toHaveLength(1));
  // Ben connects now, and is handed the mic that is about to be stopped.
  const late = sender(oldTrack);
  senders.set({}, late);
  release();
  await pick;
  expect(late.mic.sender.replaced).toEqual([next.getAudioTracks()[0]]);
  call.leave();
});
it("doesn't listen for talking on mute while the tab is hidden", () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { hidden: true });
  talkLevel.value = 0.9;
  const call = joinWithMic();
  call.setMuted(true);
  vi.advanceTimersByTime(5000);
  expect(call.view.mutedTalking).toBe(false);
  vi.stubGlobal("document", { hidden: false });
  vi.advanceTimersByTime(1000);
  expect(call.view.mutedTalking).toBe(true);
  talkLevel.value = 0;
  call.leave();
});
it("remembers a mic picked in the call as it opened, and nothing when the call ended first", async () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
  capture.asked = [];
  const call = joinWithMic();
  const pick = call.switchMic("B");
  await vi.waitFor(() => expect(capture.asked).toEqual(["B"]));
  capture.resolve!(fakeMic("B", "USB mic"));
  await pick;
  expect(JSON.parse(store.get("streamroom:mic")!)).toEqual({ id: "B", label: "USB mic" });
  store.clear();
  const late = call.switchMic("C");
  await vi.waitFor(() => expect(capture.asked).toEqual(["B", "C"]));
  call.leave();
  capture.resolve!(fakeMic("C", "Webcam mic"));
  await late;
  expect(store.size).toBe(0);
});
it("counts chat sent while we were reconnecting, even when we'd read everything before", () => {
  vi.useFakeTimers();
  const call = setup();
  const friend = "friend0001" as MemberId;
  const seen = {seq:1,from:friend,name:"Friend",at:1,body:{kind:"text" as const,text:"before"}};
  signal.events!.message({t:"chat",entry:seen});
  call.setChatOpen(true);
  call.setChatOpen(false);
  expect(call.view.unread).toBe(0);
  cues.length = 0;
  vi.advanceTimersByTime(2000);
  const missed = [2, 3].map((seq) => ({...seen, seq, at: seq, body:{kind:"text" as const,text:`missed ${seq}`}}));
  signal.events!.drop();
  signal.events!.message({t:"joined",you:"sender0002" as MemberId,resume:"token",board:"AAA=",boardEpoch:"epoch",boardGeneration:0,boardSettled:null,chat:[seen, ...missed],room:{hostId:friend,locked:false,members:[]}});
  expect(call.view.unread).toBe(2);
  expect(cues).toEqual(["chat"]);
  // A live line right after the rejoin belongs to the same burst: no second tone.
  signal.events!.message({t:"chat",entry:{...seen, seq: 4, at: 4, body:{kind:"text",text:"live"}}});
  expect(cues).toEqual(["chat"]);
  // A room that emptied and started over reuses seq 1, under a new member id.
  signal.events!.message({t:"joined",you:"sender0003" as MemberId,resume:"token",board:"AAA=",boardEpoch:"epoch",boardGeneration:0,boardSettled:null,chat:[{...seen, from:"friend0002" as MemberId, at: 9}],room:{hostId:friend,locked:false,members:[]}});
  expect(call.view.unread).toBe(1);
});
it("deafens: mutes the mic and the room, then restores the mic as it was", () => {
  const call = setup();
  const audio = (call as unknown as { audio: { deafened: boolean } }).audio;
  const lastState = () => (signal.sent.filter((m) => m.t === "state").at(-1) as { state: { muted: boolean; deafened?: boolean } }).state;
  call.setDeafened(true);
  expect(call.view.self).toMatchObject({ muted: true, deafened: true });
  expect(lastState()).toMatchObject({ muted: true, deafened: true });
  expect(audio.deafened).toBe(true);
  call.setDeafened(false);
  expect(call.view.self).toMatchObject({ muted: false, deafened: false });
  expect(audio.deafened).toBe(false);
  // Muted before deafening stays muted after.
  call.setMuted(true);
  call.setDeafened(true);
  call.setDeafened(false);
  expect(call.view.self.muted).toBe(true);
  // Unmuting while deafened brings the room back too.
  call.setDeafened(true);
  call.setMuted(false);
  expect(call.view.self).toMatchObject({ muted: false, deafened: false });
  expect(audio.deafened).toBe(false);
});
it("changes the share's quality without stopping it", async () => {
  vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {} } });
  const call = setup();
  const video = { kind: "video", contentHint: "", stop() {}, addEventListener() {}, getSettings: () => ({}), applyConstraints: vi.fn(async () => undefined) };
  const stream = { id: "screen1", getTracks: () => [video], getAudioTracks: () => [], getVideoTracks: () => [video], addTrack() {}, removeTrack() {} } as unknown as MediaStream;
  const sharing = call.startShare("saver");
  await vi.waitFor(() => expect(capture.resolve).not.toBeNull());
  capture.resolve!(stream);
  await sharing;
  expect(call.view.self.share).toMatchObject({ streamId: "screen1", preset: "text", quality: "saver" });
  await call.setSharePreset("text");
  expect(call.view.self.share).toMatchObject({ streamId: "screen1", preset: "text", quality: "text" });
  await call.setSharePreset("motion");
  expect(video.applyConstraints).toHaveBeenCalledWith({ width: { max: 2560 }, height: { max: 1440 }, frameRate: { ideal: 60, max: 60 } });
  expect(video.contentHint).toBe("motion");
  expect(call.view.self.share).toMatchObject({ streamId: "screen1", preset: "motion", quality: "motion" });
  expect(call.view.localScreen).toBe(stream);
});
it("applies quality picks in order, so a quick change back sticks", async () => {
  vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {} } });
  const call = setup();
  const pending: (() => void)[] = [];
  const video = { kind: "video", contentHint: "", stop() {}, addEventListener() {}, getSettings: () => ({}), applyConstraints: vi.fn(() => new Promise<void>((done) => pending.push(done))) };
  const stream = { id: "screen2", getTracks: () => [video], getAudioTracks: () => [], getVideoTracks: () => [video], addTrack() {}, removeTrack() {} } as unknown as MediaStream;
  const sharing = call.startShare("text");
  await vi.waitFor(() => expect(capture.resolve).not.toBeNull());
  capture.resolve!(stream);
  await sharing;
  const toMotion = call.setSharePreset("motion");
  const backToText = call.setSharePreset("text");
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  pending.shift()!();
  await toMotion;
  expect(call.view.self.share?.preset).toBe("motion");
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  pending.shift()!();
  await backToText;
  expect(call.view.self.share?.preset).toBe("text");
  expect(video.contentHint).toBe("detail");
});

it("drops a queued quality pick when its share was replaced meanwhile", async () => {
  vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {} } });
  const call = setup();
  const pending: (() => void)[] = [];
  const track = (id: string) => ({ kind: "video", contentHint: "", stop() {}, addEventListener() {}, getSettings: () => ({}), applyConstraints: vi.fn(() => new Promise<void>((done) => pending.push(done))), id });
  const screen = (id: string, video: ReturnType<typeof track>) => ({ id, getTracks: () => [video], getAudioTracks: () => [], getVideoTracks: () => [video], addTrack() {}, removeTrack() {} }) as unknown as MediaStream;
  const first = track("v1");
  let sharing = call.startShare("text");
  await vi.waitFor(() => expect(capture.resolve).not.toBeNull());
  capture.resolve!(screen("s1", first));
  await sharing;
  const toMotion = call.setSharePreset("motion");
  const backToText = call.setSharePreset("text"); // Queued behind the first, on share s1.
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  // A new share at Motion starts before the first change finishes.
  capture.resolve = null;
  sharing = call.startShare("motion");
  await vi.waitFor(() => expect(capture.resolve).not.toBeNull());
  const second = track("v2");
  capture.resolve!(screen("s2", second));
  await sharing;
  // Let every constraint change finish, so a wrongly applied pick fails the checks below, not a timeout.
  const settle = setInterval(() => pending.splice(0).forEach((done) => done()), 1);
  await toMotion;
  await backToText;
  clearInterval(settle);
  expect(call.view.self.share).toMatchObject({ streamId: "s2", preset: "motion" });
  expect(second.applyConstraints).not.toHaveBeenCalled();
});

describe("a drop that keeps the member id", () => {
  const pcStub = class { addEventListener() {} createDataChannel() { return { addEventListener() {} }; } close() {} getTransceivers() { return []; } getConfiguration() { return {}; } setConfiguration() {} };
  const iceBody = { iceServers: [{ urls: ["turn:relay.example:3478"], username: "u", credential: "c" }], ttlSeconds: 60 };
  const lastJoin = () => signal.sent.filter((m) => m.t === "join").at(-1) as Extract<ClientMessage, { t: "join" }>;

  it("asks to keep the id only when reconnecting a live tab, and keeps offering files under it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => iceBody })));
    const call = new Call("AAAAAAAAAAAAAAAAAAAAAA" as RoomId, { relayOnly: false });
    signal.events!.open();
    await vi.waitFor(() => expect(lastJoin()).toBeDefined());
    expect(lastJoin().keep).toBeUndefined();
    signal.events!.message({t:"joined",you:member,resume:"token",chat: [], board: "AAA=", boardEpoch: "epoch", boardGeneration: 0, boardSettled: null,room:{hostId:member,locked:false,members:[]}});
    call.shareFiles([new File(["hello"], "hello.txt")]);
    expect(call.view.transfers.offered.size).toBe(1);
    const card = (signal.sent.find((m) => m.t === "chat") as Extract<ClientMessage, { t: "chat" }>).body;
    const entry = { seq: 1, from: member, name: "Sender", at: 1, body: card };
    signal.events!.message({ t: "chat", entry });

    signal.events!.drop();
    signal.sent = [];
    signal.events!.open();
    await vi.waitFor(() => expect(lastJoin()?.keep).toBe(true));
    signal.events!.message({t:"joined",you:member,resume:"token2",board:"AAA=",boardEpoch:"epoch",boardGeneration:0,boardSettled:null,chat:[entry],room:{hostId:member,locked:false,members:[]}});
    expect(call.view.transfers.offered.size).toBe(1);
    // Back under a new id (the server couldn't keep it): the old cards can't be requested any more.
    signal.events!.drop();
    signal.events!.message({t:"joined",you:"sender0009" as MemberId,resume:"token3",board:"AAA=",boardEpoch:"epoch",boardGeneration:0,boardSettled:null,chat:[],room:{hostId:member,locked:false,members:[]}});
    expect(call.view.transfers.offered.size).toBe(0);
  });

  it("keeps a link from before the drop from signaling the friend's new link", () => {
    vi.stubGlobal("RTCPeerConnection", pcStub);
    const call = setup();
    signal.events!.message({t:"member-joined",member:{ id: "friend0001" as MemberId, name: "Dana", state: { muted: false, hasMic: false, share: null } }});
    const link = (call as unknown as { remotes: Map<string, { link: { events: { signal(d: object): void } } }> }).remotes.get("friend0001")!.link;
    link.events.signal({ candidate: { candidate: "a" } });
    expect(signal.sent.filter((m) => m.t === "signal")).toHaveLength(1);
    signal.events!.drop();
    link.events.signal({ candidate: { candidate: "b" } });
    expect(signal.sent.filter((m) => m.t === "signal")).toHaveLength(1);
  });

  it("addresses signals to the friend's current session", () => {
    vi.stubGlobal("RTCPeerConnection", pcStub);
    const call = setup();
    signal.events!.message({t:"member-joined",member:{ id: "friend0001" as MemberId, name: "Dana", state: { muted: false, hasMic: false, share: null }, session: "session0001" }});
    const link = (call as unknown as { remotes: Map<string, { link: { events: { signal(d: object): void } } }> }).remotes.get("friend0001")!.link;
    link.events.signal({ candidate: { candidate: "a" } });
    expect(signal.sent.filter((m) => m.t === "signal").at(-1)).toMatchObject({ to: "friend0001", session: "session0001" });
  });

  it("fails a friend's downloads only if they stay away", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", pcStub);
    const call = setup();
    const gone = vi.spyOn((call as unknown as { transfers: { memberGone(id: string): void } }).transfers, "memberGone");
    const dana = { id: "friend0001" as MemberId, name: "Dana", state: { muted: false, hasMic: false, share: null } };
    signal.events!.message({t:"member-joined",member:dana});
    signal.events!.message({t:"member-left",id:dana.id});
    await vi.advanceTimersByTimeAsync(5_000);
    signal.events!.message({t:"member-joined",member:dana});
    await vi.advanceTimersByTimeAsync(30_000);
    expect(gone).not.toHaveBeenCalled();
    signal.events!.message({t:"member-left",id:dana.id});
    // Past the server's 30 s resume grace, with a margin for a rejoin that only just made it.
    await vi.advanceTimersByTimeAsync(34_500);
    expect(gone).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(gone).toHaveBeenCalledWith(dana.id);
    gone.mockClear();
    // We drop too, and find Dana back in our own `joined`: no member-joined, but she's here.
    signal.events!.message({t:"member-joined",member:dana});
    signal.events!.message({t:"member-left",id:dana.id});
    signal.events!.drop();
    signal.events!.message({t:"joined",you:member,resume:"token2",chat: [], board: "AAA=", boardEpoch: "epoch", boardGeneration: 0, boardSettled: null,room:{hostId:member,locked:false,members:[{ id: member, name: "Sender", state: { muted: false, hasMic: false, share: null } }, dana]}});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(gone).not.toHaveBeenCalled();
    // We come back first, while Dana is still away: she gets the same grace, not an instant failure.
    signal.events!.message({t:"member-joined",member:dana});
    const transfers = (call as unknown as { transfers: { absentSenders(m: ReadonlySet<string>): string[] } }).transfers;
    const absent = vi.spyOn(transfers, "absentSenders").mockReturnValue([dana.id]);
    signal.events!.drop();
    signal.events!.message({t:"joined",you:member,resume:"token3",chat: [], board: "AAA=", boardEpoch: "epoch", boardGeneration: 0, boardSettled: null,room:{hostId:member,locked:false,members:[{ id: member, name: "Sender", state: { muted: false, hasMic: false, share: null } }]}});
    absent.mockRestore();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(gone).not.toHaveBeenCalled();
    signal.events!.message({t:"member-joined",member:dana}); // and she's back
    await vi.advanceTimersByTimeAsync(60_000);
    expect(gone).not.toHaveBeenCalled();
    // A friend who pressed Leave isn't coming back: their downloads fail at once.
    signal.events!.message({t:"member-left",id:dana.id,gone:true});
    expect(gone).toHaveBeenCalledWith(dana.id);
  });

  it("keeps good TURN credentials when a refresh comes back with STUN only, and asks again", async () => {
    vi.useFakeTimers();
    const stunOnly = { iceServers: [{ urls: ["stun:stun.example:3478"] }], ttlSeconds: null };
    const replies = [iceBody, stunOnly, iceBody];
    const fetchIce = vi.fn(async () => ({ ok: true, json: async () => replies.shift() }));
    vi.stubGlobal("fetch", fetchIce);
    const call = setup();
    const servers = () => (call as unknown as { iceServers: RTCIceServer[] }).iceServers;
    signal.events!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(servers()).toEqual(iceBody.iceServers);
    await vi.advanceTimersByTimeAsync(45_000); // the refresh: STUN only
    expect(fetchIce).toHaveBeenCalledTimes(2);
    expect(servers()).toEqual(iceBody.iceServers);
    await vi.advanceTimersByTimeAsync(60_000); // the retry
    expect(fetchIce).toHaveBeenCalledTimes(3);
    expect(servers()).toEqual(iceBody.iceServers);
  });

  it("keeps asking for relay credentials after they expire during an outage", async () => {
    vi.useFakeTimers();
    const stunOnly = { iceServers: [{ urls: ["stun:stun.example:3478"] }], ttlSeconds: null };
    const replies: unknown[] = [iceBody];
    const fetchIce = vi.fn(async () => ({ ok: true, json: async () => replies.shift() ?? stunOnly }));
    vi.stubGlobal("fetch", fetchIce);
    const call = setup();
    const servers = () => (call as unknown as { iceServers: RTCIceServer[] }).iceServers;
    signal.events!.open();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(45_000 + 60_000 * 2); // refresh, then retries past expiry at 60 s
    expect(servers()).toEqual(stunOnly.iceServers);
    const calls = fetchIce.mock.calls.length;
    replies.push(iceBody); // TURN is back
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchIce.mock.calls.length).toBe(calls + 1);
    expect(servers()).toEqual(iceBody.iceServers);
  });

  it("runs one refresh schedule even when two fetches overlap", async () => {
    vi.useFakeTimers();
    const fetchIce = vi.fn(async () => ({ ok: true, json: async () => iceBody }));
    vi.stubGlobal("fetch", fetchIce);
    const call = setup();
    signal.events!.open();
    signal.events!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchIce).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(45_500);
    expect(fetchIce).toHaveBeenCalledTimes(3);
    vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {} } });
    call.leave();
    await vi.advanceTimersByTimeAsync(200_000);
    expect(fetchIce).toHaveBeenCalledTimes(3);
  });

  it("refreshes TURN credentials before they expire and hands them to live links", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", pcStub);
    const fetchIce = vi.fn(async () => ({ ok: true, json: async () => iceBody }));
    vi.stubGlobal("fetch", fetchIce);
    const call = setup();
    signal.events!.message({t:"member-joined",member:{ id: "friend0001" as MemberId, name: "Dana", state: { muted: false, hasMic: false, share: null } }});
    const link = (call as unknown as { remotes: Map<string, { link: { setIceServers(s: RTCIceServer[]): void } }> }).remotes.get("friend0001")!.link;
    const pushed = vi.spyOn(link, "setIceServers");
    signal.events!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchIce).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(44_000);
    expect(fetchIce).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(fetchIce).toHaveBeenCalledTimes(2);
    expect(pushed).toHaveBeenLastCalledWith(iceBody.iceServers);
    // Leaving stops the refresh.
    vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {} } });
    call.leave();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchIce).toHaveBeenCalledTimes(2);
  });
});

describe("share audio and strain", () => {
  const audioTrack = (id: string) => ({ id, kind: "audio", contentHint: "", stopped: false, getSettings: () => ({}), stop() { this.stopped = true; } });
  let screens = 0;
  const shareWith = async (call: Call, audio = true) => {
    const video = { kind: "video", contentHint: "", stop() {}, addEventListener() {}, getSettings: () => ({}), applyConstraints: async () => undefined };
    const browser = audioTrack(`browser${++screens}`);
    const tracks: unknown[] = audio ? [browser] : [];
    const stream = { id: `screen${screens}`, getTracks: () => [video, ...tracks], getAudioTracks: () => tracks, getVideoTracks: () => [video], addTrack(t: unknown) { tracks.push(t); }, removeTrack(t: unknown) { tracks.splice(tracks.indexOf(t), 1); } } as unknown as MediaStream;
    const sharing = call.startShare("max");
    await vi.waitFor(() => expect(capture.resolve).not.toBeNull());
    capture.resolve!(stream);
    await sharing;
    capture.resolve = null;
    return { video, browser, stream };
  };
  type Sender = { track: unknown; replaced: unknown[]; replaceTrack(t: unknown): Promise<void> };
  type Transceiver = { sender: Sender };
  const transceiver = (track: unknown, onReplace?: () => Promise<void>): Transceiver => {
    const sender: Sender = { track, replaced: [], replaceTrack(t) { sender.replaced.push(t); return (onReplace?.() ?? Promise.resolve()).then(() => { sender.track = t; }); } };
    return { sender };
  };
  const fakeLink = () => ({
    state: "connected",
    added: [] as Transceiver[],
    removed: [] as Transceiver[],
    addTrack(track: unknown) { const t = transceiver(track); this.added.push(t); return t; },
    removeTrack(t: Transceiver) { this.removed.push(t); },
    setSendOptions() {},
    close() {},
  });
  type Senders = { mic: null; screen: Transceiver[]; screenAudio: Transceiver | null };
  const audioSenders = (track: unknown, onReplace?: () => Promise<void>): Senders => {
    const screenAudio = transceiver(track, onReplace);
    return { mic: null, screen: [transceiver({ kind: "video" }), screenAudio], screenAudio };
  };
  const sendersOf = (call: Call) => (call as unknown as { senders: Map<object, Senders> }).senders;
  const withDevice = (line: unknown) => {
    vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {}, getSupportedConstraints: () => ({}), getUserMedia: async () => ({ getAudioTracks: () => [line] }) } });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
  };
  const failing = () => Promise.reject(new Error("boom"));

  it("puts every friend back on the old sound when the switch fails partway", async () => {
    const line = audioTrack("line-in");
    withDevice(line);
    const call = setup();
    const { browser } = await shareWith(call);
    const sam = audioSenders(browser);
    const ana = audioSenders(browser, failing);
    sendersOf(call).set(fakeLink(), sam);
    sendersOf(call).set(fakeLink(), ana);
    await expect(call.switchShareAudio("line-device")).rejects.toThrow("boom");
    // Sam was moved, then moved back; nobody is left on a stopped source.
    expect(sam.screenAudio!.sender.replaced).toEqual([line, browser]);
    expect(sam.screenAudio!.sender.track).toBe(browser);
    expect(line.stopped).toBe(true);
    expect(browser.stopped).toBe(false);
    expect(call.view.audioSource).toBe("browser");
    call.leave();
  });

  it("takes back a sound it added when the switch fails partway", async () => {
    const line = audioTrack("line-in");
    withDevice(line);
    const call = setup();
    // A share with no sound: Sam gets the picture only, so a switch adds his sound.
    await shareWith(call, false);
    const samLink = fakeLink();
    const sam: Senders = { mic: null, screen: [transceiver({ kind: "video" })], screenAudio: null };
    sendersOf(call).set(samLink, sam);
    sendersOf(call).set(fakeLink(), audioSenders(null, failing));
    await expect(call.switchShareAudio("line-device")).rejects.toThrow("boom");
    expect(samLink.added).toHaveLength(1);
    expect(samLink.removed).toEqual(samLink.added);
    expect(sam.screen).toHaveLength(1);
    expect(sam.screenAudio).toBeNull();
    call.leave();
  });

  it("doesn't fail the switch for everyone when a friend leaves during it", async () => {
    const line = audioTrack("line-in");
    withDevice(line);
    const call = setup();
    const { browser } = await shareWith(call);
    const gone = fakeLink();
    sendersOf(call).set(gone, audioSenders(browser, () => { sendersOf(call).delete(gone); return failing(); }));
    const sam = audioSenders(browser);
    sendersOf(call).set(fakeLink(), sam);
    await call.switchShareAudio("line-device");
    expect(sam.screenAudio!.sender.track).toBe(line);
    expect(line.stopped).toBe(false);
    expect(call.view.audioSource).toBe("line-device");
    call.leave();
  });

  it("leaves a new share alone when the old one is stopped and restarted mid-switch", async () => {
    const line = audioTrack("line-in");
    withDevice(line);
    const call = setup();
    const { browser } = await shareWith(call);
    let release!: () => void;
    const samLink = fakeLink();
    const anaLink = fakeLink();
    sendersOf(call).set(samLink, audioSenders(browser, () => new Promise<void>((r) => { release = r; })));
    const ana = audioSenders(browser);
    sendersOf(call).set(anaLink, ana);
    const switching = call.switchShareAudio("line-device");
    await vi.waitFor(() => expect(release).toBeDefined());
    call.stopShare();
    const second = await shareWith(call);
    release();
    await switching;
    // Ana's sound on the new share is the new share's own, not the old switch's (now stopped) input.
    const anaAudio = ana.screenAudio!;
    expect(anaLink.added).toContain(anaAudio);
    expect(anaAudio.sender.track).toBe(second.browser);
    expect(anaAudio.sender.replaced).toEqual([]);
    expect(line.stopped).toBe(true);
    expect(call.view.audioSource).toBe("browser");
    call.leave();
  });

  it("leaves a joining friend's screen to attach(), and catches up one that attached mid-switch", async () => {
    const line = audioTrack("line-in");
    withDevice(line);
    const call = setup();
    const { browser } = await shareWith(call);
    // Both still waiting for their first offer, so nothing is attached yet.
    const waiting: Senders = { mic: null, screen: [], screenAudio: null };
    const attaching: Senders = { mic: null, screen: [], screenAudio: null };
    sendersOf(call).set(fakeLink(), waiting);
    sendersOf(call).set(fakeLink(), attaching);
    let release!: () => void;
    sendersOf(call).set(fakeLink(), audioSenders(browser, () => new Promise<void>((r) => { release = r; })));
    const switching = call.switchShareAudio("line-device");
    await vi.waitFor(() => expect(release).toBeDefined());
    // attach() runs now and hands this friend the stream as it is: the old sound.
    const old = transceiver(browser);
    attaching.screen = [transceiver({ kind: "video" }), old];
    attaching.screenAudio = old;
    release();
    await switching;
    expect(waiting.screen).toEqual([]);
    await vi.waitFor(() => expect(old.sender.track).toBe(line));
    call.leave();
  });

  it("runs quick picks in order, so the last one is the sound friends get", async () => {
    const lineA = audioTrack("line-a");
    const lineB = audioTrack("line-b");
    vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {}, getSupportedConstraints: () => ({}), getUserMedia: async (c: { audio: { deviceId?: { exact?: string } } }) => ({ getAudioTracks: () => [JSON.stringify(c).includes("dev-a") ? lineA : lineB] }) } });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
    const call = setup();
    const { browser } = await shareWith(call);
    let release: (() => void) | null = null;
    const sam = audioSenders(browser, () => (release ? Promise.resolve() : new Promise<void>((r) => { release = r; })));
    sendersOf(call).set(fakeLink(), sam);
    const first = call.switchShareAudio("dev-a");
    await vi.waitFor(() => expect(release).not.toBeNull());
    const second = call.switchShareAudio("dev-b");
    // Give the second pick time to reach Sam if nothing holds it back.
    await new Promise((r) => setTimeout(r, 20));
    release!();
    await Promise.all([first, second]);
    expect(sam.screenAudio!.sender.replaced).toEqual([lineA, lineB]);
    expect(sam.screenAudio!.sender.track).toBe(lineB);
    expect(lineA.stopped).toBe(true);
    expect(call.view.audioSource).toBe("dev-b");
    call.leave();
  });

  it("doesn't undo onto a new share that started while the undo waited", async () => {
    const line = audioTrack("line-in");
    withDevice(line);
    const call = setup();
    // Sam's undo is held; Ben's sound was added by the switch; Ana refuses the switch.
    await shareWith(call, false);
    let release!: () => void;
    let calls = 0;
    const sam = audioSenders(null, () => (++calls === 2 ? new Promise<void>((r) => { release = r; }) : Promise.resolve()));
    const benLink = fakeLink();
    const ben: Senders = { mic: null, screen: [transceiver({ kind: "video" })], screenAudio: null };
    // In this order: Ben's sound is added before Ana refuses, then the undo holds on Sam.
    sendersOf(call).set(fakeLink(), sam);
    sendersOf(call).set(benLink, ben);
    sendersOf(call).set(fakeLink(), audioSenders(null, failing));
    const switching = call.switchShareAudio("line-device").catch(() => undefined);
    await vi.waitFor(() => expect(release).toBeDefined());
    // A new share starts while Sam's undo waits: Ben gets the new share's sound sender.
    call.stopShare();
    const second = await shareWith(call);
    const newSound = ben.screenAudio;
    expect(newSound?.sender.track).toBe(second.browser);
    release();
    await switching;
    expect(ben.screenAudio).toBe(newSound);
    expect(benLink.removed).not.toContain(newSound);
    call.leave();
  });

  it("gives a friend whose sender refuses the undo a fresh sender with the share's sound", async () => {
    const line = audioTrack("line-in");
    withDevice(line);
    const call = setup();
    const { browser } = await shareWith(call);
    let calls = 0;
    const samLink = fakeLink();
    const sam = audioSenders(browser, () => (++calls === 2 ? failing() : Promise.resolve()));
    const before = sam.screenAudio;
    sendersOf(call).set(samLink, sam);
    sendersOf(call).set(fakeLink(), audioSenders(browser, failing));
    await expect(call.switchShareAudio("line-device")).rejects.toThrow("boom");
    expect(samLink.removed).toEqual([before]);
    expect(sam.screenAudio?.sender.track).toBe(browser);
    expect(sam.screen).toContain(sam.screenAudio);
    expect(line.stopped).toBe(true);
    call.leave();
  });

  it("gives a friend attached mid-switch a fresh sender when theirs refuses the new sound", async () => {
    vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {}, getSupportedConstraints: () => ({}) } });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
    const call = setup();
    const { browser } = await shareWith(call);
    const attachingLink = fakeLink();
    const attaching: Senders = { mic: null, screen: [], screenAudio: null };
    sendersOf(call).set(attachingLink, attaching);
    let release!: () => void;
    sendersOf(call).set(fakeLink(), audioSenders(browser, () => new Promise<void>((r) => { release = r; })));
    const switching = call.switchShareAudio("none");
    await vi.waitFor(() => expect(release).toBeDefined());
    const old = transceiver(browser, failing);
    attaching.screen = [transceiver({ kind: "video" }), old];
    attaching.screenAudio = old;
    release();
    await switching;
    // "None": the refused sender is dropped and nothing replaces it, so the browser's sound stops reaching them.
    await vi.waitFor(() => expect(attachingLink.removed).toEqual([old]));
    expect(attaching.screenAudio).toBeNull();
    expect(attaching.screen).toHaveLength(1);
    expect(call.view.audioSource).toBe("none");
    call.leave();
  });

  it("holds the next pick until a friend's refused catch-up has its fresh sender", async () => {
    const line = audioTrack("line-in");
    withDevice(line);
    const call = setup();
    const { browser } = await shareWith(call);
    const benLink = fakeLink();
    const ben: Senders = { mic: null, screen: [], screenAudio: null };
    sendersOf(call).set(benLink, ben);
    let release!: () => void;
    let held = false;
    sendersOf(call).set(fakeLink(), audioSenders(browser, () => (held ? Promise.resolve() : new Promise<void>((r) => { held = true; release = r; }))));
    const toNone = call.switchShareAudio("none");
    await vi.waitFor(() => expect(release).toBeDefined());
    // Ben attaches with the old sound; his sender will refuse the catch-up, a little later.
    let refuse!: () => void;
    const old = transceiver(browser, () => new Promise<void>((_, no) => { refuse = () => no(new Error("refused")); }));
    ben.screen = [transceiver({ kind: "video" }), old];
    ben.screenAudio = old;
    release();
    await vi.waitFor(() => expect(refuse).toBeDefined());
    // The next pick waits for the refusal to be dealt with, then works on Ben's fresh sender.
    const toLine = call.switchShareAudio("line-device");
    await new Promise((r) => setTimeout(r, 20));
    refuse();
    await toNone;
    await toLine;
    expect(benLink.removed).toEqual([old]);
    expect(ben.screenAudio?.sender.track).toBe(line);
    expect(call.view.audioSource).toBe("line-device");
    call.leave();
  });

  it("doesn't resend onto a new share when a refusal lands after a restart", async () => {
    vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {}, getSupportedConstraints: () => ({}) } });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
    const call = setup();
    const { browser } = await shareWith(call);
    const benLink = fakeLink();
    const ben: Senders = { mic: null, screen: [], screenAudio: null };
    sendersOf(call).set(benLink, ben);
    let release!: () => void;
    sendersOf(call).set(fakeLink(), audioSenders(browser, () => new Promise<void>((r) => { release = r; })));
    const toNone = call.switchShareAudio("none");
    await vi.waitFor(() => expect(release).toBeDefined());
    let refuse!: () => void;
    const old = transceiver(browser, () => new Promise<void>((_, no) => { refuse = () => no(new Error("refused")); }));
    ben.screen = [transceiver({ kind: "video" }), old];
    ben.screenAudio = old;
    release();
    await vi.waitFor(() => expect(refuse).toBeDefined());
    // The next share goes back to browser sound, so Ben has a sound sender on it to protect.
    (call as unknown as { audioSource: string }).audioSource = "browser";
    call.stopShare();
    await shareWith(call);
    const fresh = ben.screenAudio;
    expect(fresh).not.toBeNull();
    const added = benLink.added.length;
    refuse();
    await toNone;
    expect(ben.screenAudio).toBe(fresh);
    expect(benLink.added).toHaveLength(added);
    call.leave();
  });

  it("leaves a friend who left during the undo alone", async () => {
    const line = audioTrack("line-in");
    withDevice(line);
    const call = setup();
    const { browser } = await shareWith(call);
    let release!: () => void;
    let calls = 0;
    sendersOf(call).set(fakeLink(), audioSenders(browser, () => (++calls === 2 ? new Promise<void>((r) => { release = r; }) : Promise.resolve())));
    const benLink = fakeLink();
    const ben = audioSenders(browser);
    sendersOf(call).set(benLink, ben);
    sendersOf(call).set(fakeLink(), audioSenders(browser, failing));
    const switching = call.switchShareAudio("line-device").catch(() => undefined);
    await vi.waitFor(() => expect(release).toBeDefined());
    sendersOf(call).delete(benLink);
    release();
    await switching;
    expect(ben.screenAudio!.sender.replaced).toEqual([line]);
    call.leave();
  });

  const watchStrain = async (call: Call) => {
    let reason = "bandwidth";
    let reads = 0;
    let active = true;
    const link = fakeLink();
    let held: Promise<void> | null = null;
    const video = () => ({
      sender: Object.assign(transceiver({ kind: "video" }).sender, {
        getParameters: () => ({ encodings: [{ active }] }),
        getStats: async () => {
          reads++;
          if (held) await held;
          return new Map([["o", { type: "outbound-rtp", kind: "video", qualityLimitationReason: reason }]]);
        },
      }),
    });
    const senders: Senders = { mic: null, screen: [video()], screenAudio: null };
    sendersOf(call).set(link, senders);
    (call as unknown as { remotes: Map<string, unknown> }).remotes.set("sam", { info: { id: "sam", name: "Sam", state: { muted: false, hasMic: false, share: null } }, link, streams: new Map(), volume: 1, shareVolume: 1, shareStreams: new Set(), meter: null });
    return { setReason: (r: string) => { reason = r; }, setActive: (a: boolean) => { active = a; }, reads: () => reads, reconnect: () => { senders.screen = [video()]; }, hold: (p: Promise<void> | null) => { held = p; }, link };
  };
  const startSharing = async (call: Call) => {
    const sharing = shareWith(call);
    await vi.advanceTimersByTimeAsync(0);
    await sharing;
  };

  it("warns the sharer when a friend's share stays lowered past the ramp-up, and switching down starts over", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {}, getSupportedConstraints: () => ({}) } });
    const call = setup();
    await startSharing(call);
    const sam = await watchStrain(call);
    await vi.advanceTimersByTimeAsync(38_000);
    expect(call.view.shareStrain).toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(call.view.shareStrain).toEqual({ names: ["Sam"], everyone: true, reason: "bandwidth", lower: ["motion", "text"] });
    // A lighter quality gets its own warm-up and window before it's judged.
    await call.setSharePreset("motion");
    expect(call.view.shareStrain).toBeNull();
    await vi.advanceTimersByTimeAsync(38_000);
    expect(call.view.shareStrain).toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(call.view.shareStrain).toMatchObject({ lower: ["text", "saver"] });
    sam.setReason("none");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(call.view.shareStrain).toBeNull();
    call.leave();
  });

  it("stops reading stats once dismissed, stopped or left", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {}, getSupportedConstraints: () => ({}) } });
    const call = setup();
    await startSharing(call);
    const sam = await watchStrain(call);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(call.view.shareStrain).not.toBeNull();
    call.dismissStrain();
    expect(call.view.shareStrain).toBeNull();
    let reads = sam.reads();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sam.reads()).toBe(reads);
    // A new quality checks again; stopping the share ends it.
    await call.setSharePreset("motion");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(sam.reads()).toBeGreaterThan(reads);
    call.stopShare();
    reads = sam.reads();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sam.reads()).toBe(reads);
    call.leave();
  });

  it("drops a stats read still in flight when the quality changes, without blocking the new one", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {}, getSupportedConstraints: () => ({}) } });
    const call = setup();
    await startSharing(call);
    const sam = await watchStrain(call);
    await vi.advanceTimersByTimeAsync(10_000);
    // This read is held until after the quality changes.
    let release!: () => void;
    sam.hold(new Promise<void>((r) => { release = r; }));
    await vi.advanceTimersByTimeAsync(2_000);
    sam.hold(null);
    await call.setSharePreset("motion");
    // Motion's reads go ahead while the old one hangs, and the old one doesn't count when it lands.
    await vi.advanceTimersByTimeAsync(10_000);
    release();
    await vi.advanceTimersByTimeAsync(28_000);
    expect(call.view.shareStrain).toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(call.view.shareStrain).toMatchObject({ lower: ["text", "saver"] });
    call.leave();
  });

  it("gives a friend who reconnects or is out for long a fresh warm-up, and holds their count through a blip", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {}, getSupportedConstraints: () => ({}) } });
    const call = setup();
    await startSharing(call);
    const sam = await watchStrain(call);
    await vi.advanceTimersByTimeAsync(36_000);
    sam.reconnect();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(call.view.shareStrain).toBeNull();
    // Two 4 s blips, with the link back in between, neither count nor wipe what's been seen:
    // 5 samples so far, 15 more after them.
    sam.link.state = "disconnected";
    await vi.advanceTimersByTimeAsync(4_000);
    sam.link.state = "connected";
    await vi.advanceTimersByTimeAsync(2_000);
    sam.link.state = "disconnected";
    await vi.advanceTimersByTimeAsync(4_000);
    sam.link.state = "connected";
    await vi.advanceTimersByTimeAsync(26_000);
    expect(call.view.shareStrain).toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(call.view.shareStrain).not.toBeNull();
    // A longer outage (ICE restarts, same sender) is forgotten: the ramp after it warms up again.
    sam.link.state = "disconnected";
    await vi.advanceTimersByTimeAsync(10_000);
    expect(call.view.shareStrain).toBeNull();
    sam.link.state = "connected";
    await vi.advanceTimersByTimeAsync(38_000);
    expect(call.view.shareStrain).toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(call.view.shareStrain).not.toBeNull();
    call.leave();
  });

  it("judges the applied sender state even when the requested watch state differs", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {}, getSupportedConstraints: () => ({}) } });
    const call = setup();
    await startSharing(call);
    const sam = await watchStrain(call);
    const watch = (watching: string) => signal.events!.message({ t: "member-state", id: "sam" as MemberId, state: { muted: false, hasMic: false, share: null, watching } });
    // A failed resume has left the sender paused.
    sam.setActive(false);
    watch(call.view.localScreen!.id);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sam.reads()).toBe(0);
    expect(call.view.shareStrain).toBeNull();
    // A failed pause leaves the sender active, so its strain still matters.
    sam.setActive(true);
    watch("someone-else");
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sam.reads()).toBeGreaterThan(0);
    expect(call.view.shareStrain).toMatchObject({ names: ["Sam"] });
    call.leave();
  });

  describe("sending the picture only to friends watching it", () => {
    type Options = { maxBitrate: number; active?: boolean };
    const watcher = (call: Call, id: string, watching?: string | null) => {
      const options = new Map<Transceiver, Options>();
      const link = {
        remoteId: id,
        state: "connected",
        alive: true,
        options,
        addTrack(track: unknown, _stream: unknown, o: Options) { const t = transceiver(track); options.set(t, o); return t; },
        setSendOptions(t: Transceiver, o: Options) { options.set(t, o); },
        resendOffer() {},
        removeTrack() {},
        close() {},
      };
      sendersOf(call).set(link, { mic: null, screen: [], screenAudio: null });
      const state = { muted: false, hasMic: false, share: null, ...(watching === undefined ? {} : { watching }) };
      (call as unknown as { remotes: Map<string, unknown> }).remotes.set(id, { info: { id, name: id, state }, link, streams: new Map(), volume: 1, shareVolume: 1, shareStreams: new Set(), meter: null });
      const sent = (kind: string) => [...options].find(([t]) => (t.sender.track as { kind: string }).kind === kind)?.[1];
      return { video: () => sent("video")?.active, audio: () => sent("audio")?.active ?? true, watch: (w: string | null) => signal.events!.message({ t: "member-state", id: id as MemberId, state: { ...state, watching: w } }) };
    };

    it("pauses the picture to friends watching something else, and resumes it when they pick ours", async () => {
      vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {}, getSupportedConstraints: () => ({}) } });
      const call = setup();
      const old = watcher(call, "old00001");
      const lee = watcher(call, "lee00001", null);
      const { stream } = await shareWith(call);
      // An older client doesn't say what it watches, so it gets every share.
      expect(old.video()).toBe(true);
      expect(lee.video()).toBe(false);
      lee.watch(stream.id);
      expect(lee.video()).toBe(true);
      lee.watch("someone-else");
      expect(lee.video()).toBe(false);
      // The sound goes to everyone, and a new quality keeps each friend's picture paused or not.
      expect(lee.audio()).toBe(true);
      await call.setSharePreset("saver");
      expect(lee.video()).toBe(false);
      expect(old.video()).toBe(true);
      call.leave();
    });

    it.each(["member-joined", "joined"] as const)("resumes the picture on an existing link after %s", async (message) => {
      vi.stubGlobal("navigator", { mediaDevices: { removeEventListener() {}, getSupportedConstraints: () => ({}) } });
      const call = setup();
      const leeId = "lee00001" as MemberId;
      const lee = watcher(call, leeId, null);
      const { stream } = await shareWith(call);
      expect(lee.video()).toBe(false);
      const state = { muted: false, hasMic: false, share: null, watching: stream.id };
      const friend = { id: leeId, name: "Lee", state };
      if (message === "member-joined") {
        signal.events!.message({ t: "member-left", id: leeId });
        signal.events!.message({ t: "member-joined", member: friend });
      } else {
        signal.events!.drop();
        signal.events!.message({
          t: "joined", you: member, resume: "token", chat: [], board: "AAA=", boardEpoch: "epoch",
          boardGeneration: 0, boardSettled: null, room: { hostId: member, locked: false, members: [friend] },
        });
      }
      expect(lee.video()).toBe(true);
      signal.events!.message({ t: "member-state", id: leeId, state });
      expect(lee.video()).toBe(true);
      call.leave();
    });

    it("tells the room what's on its stage only when that changes", () => {
      const call = setup();
      const states = () => signal.sent.filter((m) => m.t === "state");
      call.setWatching("screen-a");
      call.setWatching("screen-a");
      call.setWatching(null);
      expect(states().map((m) => m.t === "state" && m.state.watching)).toEqual(["screen-a", null]);
    });
  });
});

it("numbers each notice raised, so the same text raised again counts as new", async () => {
  const call = setup();
  expect(call.view.notice).toBeNull();
  const seq0 = call.view.noticeSeq;
  expect(await call.sendChat("   ")).toBe(false);
  const first = call.view.noticeSeq;
  expect(call.view.notice).toBe("Write a message with visible text before sending.");
  expect(first).toBeGreaterThan(seq0);
  expect(await call.sendChat("   ")).toBe(false);
  expect(call.view.notice).toBe("Write a message with visible text before sending.");
  expect(call.view.noticeSeq).toBeGreaterThan(first);
  // Clearing isn't a new notice.
  const raised = call.view.noticeSeq;
  call.clearNotice();
  expect(call.view.noticeSeq).toBe(raised);
});
it("taps when a friend pings our shared screen: not for our own pings, not without a share, at most once a second", () => {
  vi.useFakeTimers();
  const call = setup();
  const friends = ["friend0001", "friend0002", "friend0003", "friend0004", "friend0005"] as MemberId[];
  const channels = friends.map((id) => {
    const dc = { readyState: "open", bufferedAmount: 0, onmessage: null as ((ev: MessageEvent) => void) | null, onclose: null, send() {}, close() {} };
    call.draw.channel(id, dc as unknown as RTCDataChannel);
    return dc;
  });
  const ping = (from: number, on: MemberId = member) => channels[from]!.onmessage!({ data: JSON.stringify({ t: "ping", s: on, x: 0.5, y: 0.5 }) } as MessageEvent);
  ping(0);
  expect(cues).toEqual([]); // Not sharing.
  (call as unknown as { screen: MediaStream }).screen = {} as MediaStream;
  ping(1, friends[4]); // Someone else's screen.
  call.draw.send({ t: "ping", s: member, x: 0.1, y: 0.1 }); // Our own.
  expect(cues).toEqual([]);
  // Two friends, each fresh to Draw's per-friend limit, so only the tone's own gap holds the second back.
  ping(2);
  ping(3);
  expect(cues).toEqual(["ping"]);
  vi.advanceTimersByTime(1100);
  ping(4);
  expect(cues).toEqual(["ping", "ping"]);
});

describe("links that outlive a signaling drop", () => {
  class FakeChannel extends EventTarget {
    readyState: RTCDataChannelState = "open";
    binaryType = "";
    bufferedAmount = 0;
    constructor(readonly label: string) { super(); }
    send() {}
    close() { this.readyState = "closed"; }
    /** The other end went away. */
    lose() { this.readyState = "closed"; this.dispatchEvent(new Event("close")); }
  }
  class FakePC {
    static all: FakePC[] = [];
    connectionState: RTCPeerConnectionState = "connected";
    signalingState: RTCSignalingState = "stable";
    localDescription: { type: string; sdp: string } | null = null;
    remoteDescription: { type: string; sdp: string } | null = null;
    readonly channels: FakeChannel[] = [];
    closed = false;
    /** Holds setRemoteDescription until resolved, like a slow browser. */
    hold: Promise<void> | null = null;
    onicecandidate: ((e: { candidate: { toJSON(): object } | null }) => void) | null = null;
    ondatachannel: ((e: { channel: FakeChannel }) => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    iceRestarts = 0;
    constructor() { FakePC.all.push(this); }
    restartIce() { this.iceRestarts++; }
    /** The browser reports a new connection state. */
    become(state: RTCPeerConnectionState) { this.connectionState = state; this.onconnectionstatechange?.(); }
    addEventListener() {}
    createDataChannel(label: string) { const c = new FakeChannel(label); this.channels.push(c); return c; }
    close() { this.closed = true; }
    getTransceivers() { return []; }
    addTransceiver(track: unknown) { return { sender: { track, getParameters: () => ({ encodings: [] }) }, currentDirection: null, stop() {} }; }
    getConfiguration() { return {}; }
    setConfiguration() {}
    async setRemoteDescription(d: { type: string; sdp: string }) { await this.hold; this.remoteDescription = d; this.signalingState = d.type === "offer" ? "have-remote-offer" : "stable"; }
    async setLocalDescription() {
      const answering = this.signalingState === "have-remote-offer";
      this.localDescription = { type: answering ? "answer" : "offer", sdp: "a=fingerprint:sha-256 OURS" };
      this.signalingState = answering ? "stable" : "have-local-offer";
    }
    ctl() { return this.channels.find((c) => c.label === "ctl")!; }
    candidate() { this.onicecandidate?.({ candidate: { toJSON: () => ({ candidate: "c" }) } }); }
  }
  // Ids above ours: we're the impolite side, so our links open "ctl" themselves.
  const quiet = { muted: false, hasMic: false, share: null };
  const dana = { id: "zdana00001" as MemberId, name: "Dana", state: quiet, session: "dana-s1" };
  const eli = { id: "zeli000001" as MemberId, name: "Eli", state: quiet, session: "eli-s1" };
  const me = { id: member, name: "Sender", state: quiet };
  const signals = () => signal.sent.filter((m) => m.t === "signal") as Extract<ClientMessage, { t: "signal" }>[];
  const pcs = () => FakePC.all;
  const seat = (call: Call, id: MemberId) => call.view.members.find((m) => m.id === id);
  const rejoin = (you: MemberId, members: typeof dana[]) => {
    signal.events!.drop();
    signal.events!.message({ t: "joined", you, resume: "token2", chat: [], board: "AAA=", boardEpoch: "epoch", boardGeneration: 0, boardSettled: null, room: { hostId: member, locked: false, members: [{ ...me, id: you }, ...members] } });
  };
  const start = (...friends: typeof dana[]) => {
    vi.useFakeTimers();
    FakePC.all = [];
    vi.stubGlobal("RTCPeerConnection", FakePC);
    const call = setup();
    for (const f of friends) signal.events!.message({ t: "member-joined", member: f });
    cues.length = 0;
    signal.sent = [];
    return call;
  };

  it("confirms a removal only when that friend is gone", async () => {
    const call = start(dana, eli);
    const confirmed = vi.fn();
    const removal = call.remove(dana.id).then(confirmed);
    expect(signal.sent).toContainEqual({ t: "remove", id: dana.id });

    signal.events!.message({ t: "member-left", id: dana.id });
    signal.events!.message({ t: "member-left", id: eli.id, gone: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(confirmed).not.toHaveBeenCalled();

    signal.events!.message({ t: "member-left", id: dana.id, gone: true });
    await removal;
    expect(confirmed).toHaveBeenCalledExactlyOnceWith("Dana was removed.");
  });

  it("fails an unconfirmed removal on a drop and lets the host retry after reconnecting", async () => {
    const call = start(dana);
    const removal = call.remove(dana.id);
    signal.events!.drop();
    expect(await removal).toBeNull();
    expect(call.view.notice).toBe("Dana wasn't removed because the connection dropped. Try again.");

    expect(await call.remove(dana.id)).toBeNull();
    expect(signal.sent.filter((message) => message.t === "remove")).toHaveLength(1);

    signal.events!.message({ t: "joined", you: member, resume: "token2", chat: [], board: "AAA=", boardEpoch: "epoch", boardGeneration: 0, boardSettled: null, room: { hostId: member, locked: false, members: [me, dana] } });
    const retry = call.remove(dana.id);
    expect(signal.sent.filter((message) => message.t === "remove")).toHaveLength(2);
    signal.events!.message({ t: "member-left", id: dana.id, gone: true });
    expect(await retry).toBe("Dana was removed.");
  });

  it("lets go of a removal when the friend's seat runs out before the server answers", async () => {
    const call = start(dana);
    signal.events!.message({ t: "member-left", id: dana.id });
    const removal = call.remove(dana.id);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(await removal).toBeNull();
    signal.events!.message({ t: "member-joined", member: dana });
    const retry = call.remove(dana.id);
    expect(signal.sent.filter((message) => message.t === "remove")).toHaveLength(2);
    signal.events!.message({ t: "member-left", id: dana.id, gone: true });
    expect(await retry).toBe("Dana was removed.");
  });

  it("lets go of a removal when host passes to someone else", async () => {
    const call = start(dana);
    const removal = call.remove(dana.id);
    signal.events!.message({ t: "room", hostId: eli.id, locked: false });
    expect(await removal).toBeNull();
  });

  it("keeps a friend's link through their blip, with no tones, and drops them once the grace runs out", async () => {
    const call = start(dana);
    const [pc] = pcs();
    signal.events!.message({ t: "member-left", id: dana.id });
    expect(pc!.closed).toBe(false);
    expect(seat(call, dana.id)).toMatchObject({ away: true });
    await vi.advanceTimersByTimeAsync(34_000);
    expect(pc!.closed).toBe(false);
    expect(cues).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pc!.closed).toBe(true);
    expect(seat(call, dana.id)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cues).toEqual(["leave"]);
  });

  it("drops a friend who pressed Leave at once", () => {
    const call = start(dana);
    signal.events!.message({ t: "member-left", id: dana.id, gone: true });
    expect(pcs()[0]!.closed).toBe(true);
    expect(seat(call, dana.id)).toBeUndefined();
  });

  it("drops a friend whose link was already down when they left, as before", () => {
    const call = start(dana);
    pcs()[0]!.connectionState = "failed";
    signal.events!.message({ t: "member-left", id: dana.id });
    expect(pcs()[0]!.closed).toBe(true);
    expect(seat(call, dana.id)).toBeUndefined();
  });

  it("takes a friend back on the same link, silently, and signals their new session", async () => {
    const call = start(dana);
    const [pc] = pcs();
    signal.events!.message({ t: "member-left", id: dana.id });
    pc!.candidate(); // While Dana is away: it would never arrive.
    expect(signals()).toHaveLength(0);
    const back = { ...dana, session: "dana-s2", state: { ...quiet, muted: true } };
    signal.events!.message({ t: "member-joined", member: back });
    expect(pcs()).toHaveLength(1);
    expect(pc!.closed).toBe(false);
    expect(seat(call, dana.id)).toMatchObject({ away: false, state: { muted: true } });
    pc!.candidate();
    expect(signals().at(-1)).toMatchObject({ to: dana.id, session: "dana-s2" });
    // Her grace is over: no drop later.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pc!.closed).toBe(false);
    expect(cues).toEqual([]);
  });

  it("keeps our links through our own blip, adds who arrived, and holds who's away", async () => {
    const call = start(dana, eli);
    const [danaPc, eliPc] = pcs();
    const fay = { id: "zfay000001" as MemberId, name: "Fay", state: quiet, session: "fay-s1" };
    signal.events!.drop();
    danaPc!.candidate(); // Offline: lost.
    expect(signals()).toHaveLength(0);
    signal.events!.message({ t: "joined", you: member, resume: "token2", chat: [], board: "AAA=", boardEpoch: "epoch", boardGeneration: 0, boardSettled: null, room: { hostId: member, locked: false, members: [me, { ...dana, session: "dana-s2" }, fay] } });
    expect(danaPc!.closed).toBe(false);
    expect(eliPc!.closed).toBe(false);
    expect(pcs()).toHaveLength(3);
    expect(call.view.members.map((m) => [m.name, m.away])).toEqual([["Dana", false], ["Eli", true], ["Fay", false]]);
    danaPc!.candidate();
    expect(signals().at(-1)).toMatchObject({ to: dana.id, session: "dana-s2" });
    // Friends hear about anything that changed while the join was on its way.
    expect(signal.sent.some((m) => m.t === "state")).toBe(true);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(eliPc!.closed).toBe(true);
    expect(seat(call, eli.id)).toBeUndefined();
  });

  it("starts every link over when we come back under a new id", () => {
    start(dana);
    rejoin("sender0009" as MemberId, [dana]);
    expect(pcs()[0]!.closed).toBe(true);
    expect(pcs()).toHaveLength(2);
  });

  it("sends an offer again when it was made while signaling was down", () => {
    start(dana, eli);
    const [danaPc, eliPc] = pcs();
    for (const pc of [danaPc!, eliPc!]) {
      pc.signalingState = "have-local-offer";
      pc.localDescription = { type: "offer", sdp: "offer-sdp" };
    }
    // We blip: both offers go again on our return.
    rejoin(member, [dana, eli]);
    expect(signals().map((s) => [s.to, s.data.description?.sdp])).toEqual([[dana.id, "offer-sdp"], [eli.id, "offer-sdp"]]);
    // Dana blips: hers goes again when she's back.
    signal.sent = [];
    signal.events!.message({ t: "member-left", id: dana.id });
    signal.events!.message({ t: "member-joined", member: dana });
    expect(signals().map((s) => s.to)).toEqual([dana.id]);
    // A settled link sends nothing.
    signal.sent = [];
    danaPc!.signalingState = "stable";
    rejoin(member, [dana, eli]);
    expect(signals().map((s) => s.to)).toEqual([eli.id]);
  });

  it("rebuilds only the pair whose other end closed, once, and silences the old link", async () => {
    const call = start(dana, eli);
    const [danaPc, eliPc] = pcs();
    // An offer the old link is still answering when it's replaced.
    let release = () => {};
    danaPc!.hold = new Promise((r) => (release = r));
    signal.events!.message({ t: "signal", from: dana.id, data: { description: { type: "offer", sdp: "v=0\r\n" } } });
    await vi.advanceTimersByTimeAsync(0);
    danaPc!.ctl().lose();
    expect(danaPc!.closed).toBe(true);
    expect(eliPc!.closed).toBe(false);
    expect(pcs()).toHaveLength(3);
    expect(seat(call, dana.id)).toMatchObject({ away: false });
    // The old link's late events change nothing.
    danaPc!.ctl().dispatchEvent(new Event("close"));
    expect(pcs()).toHaveLength(3);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(danaPc!.localDescription?.type).toBe("answer");
    expect(signals()).toHaveLength(0);
    pcs()[2]!.candidate();
    expect(signals()).toHaveLength(1);
  });

  it("drops an away friend whose other end closed, with the usual delayed tone", async () => {
    const call = start(dana);
    signal.events!.message({ t: "member-left", id: dana.id });
    pcs()[0]!.ctl().lose();
    expect(pcs()[0]!.closed).toBe(true);
    expect(pcs()).toHaveLength(1);
    expect(seat(call, dana.id)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(cues).toEqual(["leave"]);
  });

  it("closes a link that died while we were offline, and builds a new one when we're back", () => {
    start(dana);
    signal.events!.drop();
    pcs()[0]!.ctl().lose();
    expect(pcs()[0]!.closed).toBe(true);
    expect(pcs()).toHaveLength(1);
    signal.events!.message({ t: "joined", you: member, resume: "token2", chat: [], board: "AAA=", boardEpoch: "epoch", boardGeneration: 0, boardSettled: null, room: { hostId: member, locked: false, members: [me, dana] } });
    expect(pcs()).toHaveLength(2);
  });

  it("starts over with an offer from the friend's new connection, and hands it to the new link", async () => {
    start(dana, eli);
    const [danaPc, eliPc] = pcs();
    danaPc!.remoteDescription = { type: "answer", sdp: "v=0\r\na=fingerprint:sha-256 AA:BB\r\n" };
    // A renegotiation from the same connection goes to the same link.
    signal.events!.message({ t: "signal", from: dana.id, data: { description: { type: "offer", sdp: "v=0\r\na=fingerprint:sha-256 AA:BB\r\n" } } });
    await vi.advanceTimersByTimeAsync(0);
    expect(pcs()).toHaveLength(2);
    const fresh = "v=0\r\na=fingerprint:sha-256 CC:DD\r\n";
    signal.events!.message({ t: "signal", from: dana.id, data: { description: { type: "offer", sdp: fresh } } });
    await vi.advanceTimersByTimeAsync(0);
    expect(danaPc!.closed).toBe(true);
    expect(eliPc!.closed).toBe(false);
    expect(pcs()).toHaveLength(3);
    expect(pcs()[2]!.remoteDescription?.sdp).toBe(fresh);
    expect(signals().at(-1)).toMatchObject({ to: dana.id, data: { description: { type: "answer" } } });
  });

  it("starts over when the friend answers from a new connection, and keeps that answer off the new link", async () => {
    start(dana, eli);
    const [danaPc, eliPc] = pcs();
    const answer = (sdp: string) => {
      danaPc!.signalingState = "have-local-offer";
      signal.events!.message({ t: "signal", from: dana.id, data: { description: { type: "answer", sdp } } });
    };
    danaPc!.remoteDescription = { type: "answer", sdp: "v=0\r\na=fingerprint:sha-256 AA:BB\r\n" };
    // An answer from the same connection settles the same link.
    answer("v=0\r\na=fingerprint:sha-256 AA:BB\r\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(danaPc!.signalingState).toBe("stable");
    expect(pcs()).toHaveLength(2);
    // Our offer, sent again after a blip, reached a connection Dana built since: the answer is to our old link.
    answer("v=0\r\na=fingerprint:sha-256 CC:DD\r\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(danaPc!.closed).toBe(true);
    expect(eliPc!.closed).toBe(false);
    expect(pcs()).toHaveLength(3);
    const fresh = pcs()[2]!;
    expect(fresh.remoteDescription).toBeNull();
    // Her next offer comes from that connection, and the new link takes it.
    signal.events!.message({ t: "signal", from: dana.id, data: { description: { type: "offer", sdp: "v=0\r\na=fingerprint:sha-256 CC:DD\r\n" } } });
    await vi.advanceTimersByTimeAsync(0);
    expect(pcs()).toHaveLength(3);
    expect(fresh.remoteDescription?.type).toBe("offer");
    expect(signals().at(-1)).toMatchObject({ to: dana.id, data: { description: { type: "answer" } } });
  });

  it("starts over with a friend whose link stopped carrying data, instead of resending into it", () => {
    const call = start(dana, eli);
    const [danaPc, eliPc] = pcs();
    for (const pc of [danaPc!, eliPc!]) {
      pc.signalingState = "have-local-offer";
      pc.localDescription = { type: "offer", sdp: "offer-sdp" };
    }
    // Our blip: the link to Dana failed meanwhile, and she may have built a new one.
    signal.events!.drop();
    danaPc!.connectionState = "failed";
    signal.events!.message({ t: "joined", you: member, resume: "token2", chat: [], board: "AAA=", boardEpoch: "epoch", boardGeneration: 0, boardSettled: null, room: { hostId: member, locked: false, members: [me, dana, eli] } });
    expect(danaPc!.closed).toBe(true);
    expect(eliPc!.closed).toBe(false);
    expect(pcs()).toHaveLength(3);
    expect(signals().map((s) => [s.to, s.data.description?.sdp])).toEqual([[eli.id, "offer-sdp"]]);
    // Dana's blip: her link was carrying data when she left, and stopped before she was back.
    signal.events!.message({ t: "member-left", id: dana.id });
    expect(seat(call, dana.id)).toMatchObject({ away: true });
    pcs()[2]!.connectionState = "failed";
    signal.events!.message({ t: "member-joined", member: dana });
    expect(pcs()[2]!.closed).toBe(true);
    expect(pcs()).toHaveLength(4);
    expect(seat(call, dana.id)).toMatchObject({ away: false });
  });

  it("restarts ICE on a friend's return when their link is settled but not connected", () => {
    start(dana, eli);
    const [danaPc, eliPc] = pcs();
    // Candidates Dana trickled while we were offline were lost: her link is stuck checking.
    signal.events!.drop();
    danaPc!.connectionState = "disconnected";
    rejoin(member, [dana, eli]);
    expect(danaPc!.closed).toBe(false);
    expect(danaPc!.iceRestarts).toBe(1);
    expect(eliPc!.iceRestarts).toBe(0);
    // Her own blip, same again.
    signal.events!.message({ t: "member-left", id: dana.id });
    signal.events!.message({ t: "member-joined", member: dana });
    expect(danaPc!.iceRestarts).toBe(2);
    // A pending offer is resent instead: it restarts nothing.
    danaPc!.signalingState = "have-local-offer";
    danaPc!.localDescription = { type: "offer", sdp: "offer-sdp" };
    signal.sent = [];
    rejoin(member, [dana, eli]);
    expect(danaPc!.iceRestarts).toBe(2);
    expect(signals().map((s) => s.to)).toEqual([dana.id]);
  });

  describe("a friend whose page died and who came back as someone new", () => {
    const dana2 = { ...dana, id: "zdana00002" as MemberId, session: "dana2-s1" };

    it("drops the old seat at once when its link is down, with no tones", async () => {
      const call = start(dana);
      const [old] = pcs();
      signal.events!.message({ t: "member-left", id: dana.id });
      old!.connectionState = "disconnected";
      signal.events!.message({ t: "member-joined", member: dana2 });
      expect(old!.closed).toBe(true);
      expect(call.view.members.map((m) => [m.id, m.away])).toEqual([[dana2.id, false]]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(cues).toEqual([]);
    });

    it("drops the old seat once its link stops working, with no tones", async () => {
      const call = start(dana);
      const [old] = pcs();
      signal.events!.message({ t: "member-left", id: dana.id });
      signal.events!.message({ t: "member-joined", member: dana2 });
      // Still connected: it may be a different Dana mid-blip.
      expect(call.view.members.map((m) => [m.id, m.away])).toEqual([[dana.id, true], [dana2.id, false]]);
      old!.become("disconnected");
      expect(old!.closed).toBe(true);
      expect(call.view.members.map((m) => m.id)).toEqual([dana2.id]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(cues).toEqual([]);
    });

    it("drops the old seat without a tone when its other end closes after the new arrival", async () => {
      const call = start(dana);
      signal.events!.message({ t: "member-left", id: dana.id });
      signal.events!.message({ t: "member-joined", member: dana2 });
      pcs()[0]!.ctl().lose();
      expect(call.view.members.map((m) => m.id)).toEqual([dana2.id]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(cues).toEqual([]);
    });

    it("drops the old seat when we come back from our own blip to find them there", () => {
      const call = start(dana);
      signal.events!.drop();
      pcs()[0]!.connectionState = "disconnected";
      rejoin(member, [dana2]);
      expect(pcs()[0]!.closed).toBe(true);
      expect(call.view.members.map((m) => m.id)).toEqual([dana2.id]);
    });

    it("keeps a friend's link through their blip when a namesake was already here, with no tones", async () => {
      const call = start(dana, dana2);
      const [real] = pcs();
      // Dana's network changes: her signaling drops and her link stutters.
      signal.events!.message({ t: "member-left", id: dana.id });
      real!.become("disconnected");
      expect(real!.closed).toBe(false);
      signal.events!.message({ t: "member-joined", member: { ...dana, session: "dana-s2" } });
      expect(real!.closed).toBe(false);
      expect(pcs()).toHaveLength(2);
      expect(call.view.members.map((m) => [m.id, m.away])).toEqual([[dana.id, false], [dana2.id, false]]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(cues).toEqual([]);
    });

    it("takes back a known away friend in our own joined before weighing a namesake listed first", () => {
      const call = start(dana);
      const [real] = pcs();
      signal.events!.message({ t: "member-left", id: dana.id });
      real!.connectionState = "disconnected";
      rejoin(member, [dana2, { ...dana, session: "dana-s2" }]);
      expect(real!.closed).toBe(false);
      expect(call.view.members.map((m) => [m.id, m.away])).toEqual([[dana.id, false], [dana2.id, false]]);
    });

    it("keeps a seat the server still holds after its link fails, and lets it heal on the same link", async () => {
      const call = start(dana);
      const [old] = pcs();
      const sdp = "v=0\r\na=fingerprint:sha-256 AA:BB\r\n";
      old!.remoteDescription = { type: "answer", sdp };
      // Her laptop froze: no member-left, the server waits for the socket to time out. A Dana joins meanwhile.
      old!.become("disconnected");
      signal.events!.message({ t: "member-joined", member: dana2 });
      old!.become("failed");
      // It may be another Dana whose laptop comes back: still in the room, so still here.
      expect(old!.closed).toBe(false);
      expect(call.view.members.map((m) => [m.id, m.connection])).toEqual([[dana.id, "failed"], [dana2.id, "connected"]]);
      // It does, on the same socket: its ICE restart reaches the same link, which answers it.
      signal.sent = [];
      signal.events!.message({ t: "signal", from: dana.id, data: { description: { type: "offer", sdp } } });
      await vi.advanceTimersByTimeAsync(0);
      old!.become("connected");
      expect(pcs()).toHaveLength(2);
      expect(signals().map((s) => [s.to, s.data.description?.type])).toEqual([[dana.id, "answer"]]);
      expect(call.view.members.map((m) => [m.id, m.connection])).toEqual([[dana.id, "connected"], [dana2.id, "connected"]]);
      expect(cues).toEqual([]);
    });

    it("drops a seat the server still holds when its member-left comes, silently if they came back after it broke", async () => {
      const call = start(dana);
      const [old] = pcs();
      old!.become("disconnected");
      signal.events!.message({ t: "member-joined", member: dana2 });
      old!.become("failed");
      // The server gives up on the old socket much later.
      await vi.advanceTimersByTimeAsync(50_000);
      expect(old!.closed).toBe(false);
      signal.events!.message({ t: "member-left", id: dana.id });
      expect(old!.closed).toBe(true);
      expect(call.view.members.map((m) => m.id)).toEqual([dana2.id]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(cues).toEqual([]);
      // With no namesake after it, a seat leaves with the usual tone.
      pcs()[1]!.become("failed");
      signal.events!.message({ t: "member-left", id: dana2.id });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(cues).toEqual(["leave"]);
    });

    it("keeps a seat whose link fails when its namesake was here before it broke", () => {
      const call = start(dana, dana2);
      const [real] = pcs();
      real!.become("failed");
      expect(real!.closed).toBe(false);
      expect(call.view.members.map((m) => m.id)).toEqual([dana.id, dana2.id]);
      // Or a namesake arrives while its link works.
      const dana3 = { ...dana, id: "zdana00003" as MemberId, session: "dana3-s1" };
      real!.become("connected");
      signal.events!.message({ t: "member-joined", member: dana3 });
      real!.become("failed");
      expect(real!.closed).toBe(false);
      expect(cues).toEqual(["join"]);
    });

    it("leaves an away friend alone when someone with another name arrives, or nobody does", async () => {
      const call = start(dana);
      const [old] = pcs();
      signal.events!.message({ t: "member-left", id: dana.id });
      old!.become("disconnected");
      signal.events!.message({ t: "member-joined", member: eli });
      expect(old!.closed).toBe(false);
      expect(call.view.members.map((m) => [m.name, m.away])).toEqual([["Dana", true], ["Eli", false]]);
      expect(cues).toEqual(["join"]);
    });
  });

  it("keeps a link whose other end opens a second control channel", () => {
    start(dana);
    const [pc] = pcs();
    const extra = new FakeChannel("ctl");
    pc!.ondatachannel!({ channel: extra });
    // Turned away as a duplicate; its close says nothing about the link.
    expect(extra.readyState).toBe("closed");
    extra.lose();
    expect(pc!.closed).toBe(false);
    expect(pcs()).toHaveLength(1);
    // The first one still speaks for the link.
    pc!.ctl().lose();
    expect(pc!.closed).toBe(true);
    expect(pcs()).toHaveLength(2);
  });

  it.each(["full", "locked"] as const)("lets go of the whole call when the room turns it away on return (%s)", async (code) => {
    vi.useFakeTimers();
    FakePC.all = [];
    vi.stubGlobal("RTCPeerConnection", FakePC);
    const call = joinWithMic();
    const video = { kind: "video", stop: vi.fn(), addEventListener() {}, getSettings: () => ({}) };
    const sharing = call.startShare("text");
    await vi.waitFor(() => expect(capture.resolve).not.toBeNull());
    capture.resolve!({ id: "screen", getTracks: () => [video], getAudioTracks: () => [], getVideoTracks: () => [video] } as unknown as MediaStream);
    await sharing;
    capture.resolve = null;
    signal.events!.message({ t: "joined", you: member, resume: "token", chat: [], board: "AAA=", boardEpoch: "epoch", boardGeneration: 0, boardSettled: null, room: { hostId: member, locked: false, members: [me] } });
    signal.events!.message({ t: "member-joined", member: dana });
    const voice = (call as unknown as { voice: { disposed: boolean } }).voice;
    // Sent in the call, unconfirmed when the socket drops.
    const sent = call.sendChat("are you there?");
    expect(signal.sent.at(-1)).toMatchObject({ t: "chat" });
    const settled = vi.fn();
    void sent.then(settled);
    signal.events!.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).not.toHaveBeenCalled();
    signal.events!.message({ t: "error", code, message: code });
    expect(await sent).toBe(false);
    expect(call.view.phase).toBe(code);
    expect(pcs()[0]!.closed).toBe(true);
    expect(call.view.members).toEqual([]);
    expect(voice.disposed).toBe(true);
    expect(video.stop).toHaveBeenCalled();
    expect(call.view.localScreen).toBeNull();
    // Nothing goes out any more, not even what a timer would have sent.
    signal.sent = [];
    await vi.advanceTimersByTimeAsync(120_000);
    expect(signal.sent).toEqual([]);
  });
});

describe("board", () => {
  const friendUpdate = (text: string) => {
    const doc = new Y.Doc();
    doc.getText("notes").insert(0, text);
    return toBase64(Y.encodeStateAsUpdate(doc));
  };

  it("shows a friend's change and marks it unseen only while the board is closed", () => {
    const call = setup();
    signal.events!.message({ t: "board", update: friendUpdate("from a friend") });
    expect(call.view.board.notes).toBe("from a friend");
    expect(call.view.board.unseen).toBe(true);
    call.setBoardOpen(true);
    expect(call.view.board.unseen).toBe(false);
    signal.events!.message({ t: "board", update: friendUpdate("more") });
    expect(call.view.board.unseen).toBe(false);
  });

  it("uses the first snapshot and each new epoch as the unseen baseline", () => {
    const call = new Call("AAAAAAAAAAAAAAAAAAAAAA" as RoomId, { relayOnly: false });
    const joined = (board: string, boardEpoch: string) => {
      signal.events!.message({ t: "joined", you: member, resume: "token", chat: [], board, boardEpoch, boardGeneration: 0, boardSettled: null, room: { hostId: member, locked: false, members: [] } });
    };
    joined(friendUpdate("Already here"), "first");
    const first = call.view.board;
    signal.events!.message({ t: "board", update: friendUpdate("New edit") });
    expect(call.view.board.unseen).toBe(true);
    joined(friendUpdate("Another room"), "next");
    expect(first).toMatchObject({ notes: "Already here", unseen: false });
    expect(call.view.board).toMatchObject({ notes: "Another room", unseen: false });
  });

  it("sends local edits after a short batch, and holds them while offline until the rejoin", () => {
    vi.useFakeTimers();
    const call = setup();
    call.board.addItem("Bring snacks");
    expect(signal.sent.filter((m) => m.t === "board")).toHaveLength(0);
    vi.advanceTimersByTime(100);
    expect(signal.sent.filter((m) => m.t === "board")).toHaveLength(1);
    expect(call.view.board.items.map((i) => [i.text, i.by])).toEqual([["Bring snacks", ""]]);
    signal.sent = [];
    signal.events!.drop();
    call.board.addItem("Offline item");
    vi.advanceTimersByTime(1000);
    expect(signal.sent.filter((m) => m.t === "board")).toHaveLength(0);
    signal.events!.message({ t: "joined", you: member, resume: "token2", chat: [], board: "AAA=", boardEpoch: "epoch", boardGeneration: 0, boardSettled: null, room: { hostId: member, locked: false, members: [] } });
    const first = signal.sent.find((m) => m.t === "board");
    if (!first) throw new Error("expected retry after the rejoin");
    signal.events!.message({ t: "board-reply", seq: first.seq, code: "ok" });
    vi.advanceTimersByTime(1);
    const resent = signal.sent.filter((m) => m.t === "board");
    const server = new Y.Doc();
    for (const m of resent) if (m.t === "board") Y.applyUpdate(server, fromBase64(m.update)!);
    expect(server.getArray("items").length).toBe(2);
  });

  it("shows a refused board update without failing a chat message on its way", async () => {
    vi.useFakeTimers();
    const call = setup();
    call.board.addItem("Bring snacks");
    vi.advanceTimersByTime(100);
    const sent = signal.sent.find((m) => m.t === "board");
    if (!sent) throw new Error("expected a board update");
    const pending = call.sendChat("still sending");
    const refused = { seq: sent.seq, generation: sent.generation, code: "board_invalid", message: "The board couldn't apply that change." } as const;
    signal.events!.message({ t: "board-reply", ...refused, board: friendUpdate("Authoritative notes"), generation: 0, settled: refused });
    expect(call.view.notice).toContain("Couldn't share your checklist edit.");
    expect(call.view.board).toMatchObject({ items: [], notes: "Authoritative notes", unseen: false });
    signal.events!.message({ t: "chat", entry: { seq: 1, from: member, name: "Sender", at: 1, body: { kind: "text", text: "still sending" } } });
    expect(await pending).toBe(true);
  });

  it("tracks unsent board work in the view until the server acknowledges it", () => {
    vi.useFakeTimers();
    const call = setup();
    expect(call.view.board.unsent).toBe(false);
    call.board.addItem("Queued item");
    expect(call.view.board.unsent).toBe(true);
    vi.advanceTimersByTime(100);
    const sent = signal.sent.find((m) => m.t === "board");
    if (!sent) throw new Error("expected a board update");
    expect(call.view.board.unsent).toBe(true);
    signal.events!.message({ t: "board-reply", seq: sent.seq, code: "ok" });
    expect(call.view.board.unsent).toBe(false);
  });

  it("notices instead of silently dropping board-clear while offline", () => {
    const call = new Call("AAAAAAAAAAAAAAAAAAAAAA" as RoomId, { relayOnly: false });
    signal.events!.message({
      t: "joined", you: member, resume: "token", chat: [],
      board: "AAA=", boardEpoch: "epoch", boardGeneration: 0, boardSettled: null, boardCleared: 0,
      room: { hostId: member, locked: false, members: [] },
    });
    expect(call.view.board.canClear).toBe(true);
    signal.sent = [];
    signal.events!.drop();
    call.clearBoard();
    expect(signal.sent).toEqual([]);
    expect(call.view.board.notice).toBe("Reconnect to clear the board.");
  });
});
