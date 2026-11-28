import { useEffect, useRef, useState } from "preact/hooks";
import type { RoomId, RoomPeek } from "../../shared/protocol.ts";
import { readResume } from "../rtc/call.ts";
import { findSavedMic, getMic, listMics, saveMic, savedMic } from "../rtc/media.ts";
import { Notice } from "./App.tsx";
import { MicIcon } from "./icons.tsx";
import { rememberRoom } from "./YourRooms.tsx";

export interface JoinChoice {
  name: string;
  mic: MediaStream | null;
  deviceId: string | null;
  /** The host kept this room: its link never expires. */
  permanent: boolean;
}

type MicStatus = { kind: "asking" } | { kind: "ready"; stream: MediaStream } | { kind: "blocked"; message: string };

const NAME_KEY = "streamroom:name";

function savedName(): string {
  try {
    return localStorage.getItem(NAME_KEY) ?? "";
  } catch {
    return "";
  }
}

export function Lobby({ roomId, relayOnly, onJoin }: { roomId: RoomId; relayOnly: boolean; onJoin: (c: JoinChoice) => void }) {
  const [missing, setMissing] = useState(false);
  const [peek, setPeek] = useState<RoomPeek | null>(null);
  const [name, setName] = useState(savedName);
  const [mic, setMic] = useState<MicStatus>({ kind: "asking" });
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  // The mic picked last time; if it's gone, getMic opens the default one instead.
  const [deviceId, setDeviceId] = useState<string | null>(() => savedMic()?.id ?? null);
  /** Bumped by every pick, so picking the mic that just fell back to the default tries it again. */
  const [attempt, setAttempt] = useState(0);
  const handedOff = useRef(false);
  /** The saved mic is looked up by name once, on the first open. */
  const relinked = useRef(false);
  /** A mic was chosen here (or re-found by name): remember it once it opens. */
  const picked = useRef(false);
  const meterRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch(`/api/rooms/${roomId}`)
        .then((r) => { if (r.status === 404) { if (alive) setMissing(true); throw new Error("Unknown room"); } return r.json() as Promise<RoomPeek>; })
        .then((p) => alive && setPeek(p))
        .catch(() => undefined);
    void load();
    const t = setInterval(load, 4000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [roomId]);

  // Open the chosen mic for the preview meter; it is handed to the call on join.
  useEffect(() => {
    let cancelled = false;
    let stream: MediaStream | null = null;
    setMic({ kind: "asking" });
    getMic(deviceId)
      .then(async (s) => {
        if (cancelled) return s.getTracks().forEach((t) => t.stop());
        stream = s;
        // Not knowing the names only costs the menu; the mic that opened still works.
        const list = await listMics().catch(() => []);
        if (cancelled) return;
        setDevices(list);
        const opened = s.getAudioTracks()[0]?.getSettings().deviceId;
        // Without names (the list failed) the search waits for a later open.
        if (!relinked.current && list.length > 0) {
          relinked.current = true;
          // The browser can give the saved mic a new id on a later visit; find it by name and open that
          // instead. Not ready until then, so Join can't take the wrong mic.
          const saved = savedMic();
          const want = findSavedMic(list, saved);
          if (want && want !== opened && want !== deviceId) {
            picked.current = true;
            setDeviceId(want);
            return;
          }
          // It opened as the default under a new id: keep the new id, so next time skips the search.
          if (saved && want && want === opened && want !== saved.id) saveMic({ id: want, label: saved.label });
        }
        // Only what really opened: a busy or missing mic falls back to the default, which isn't a choice.
        if (picked.current && opened && opened === deviceId) saveMic({ id: opened, label: s.getAudioTracks()[0]?.label ?? "" });
        setMic({ kind: "ready", stream: s });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const denied = err instanceof DOMException && (err.name === "NotAllowedError" || err.name === "SecurityError");
        setMic({
          kind: "blocked",
          message: denied
            ? "Microphone access is blocked. Allow it from the address bar, or join without a mic."
            : !window.isSecureContext
              ? "Browsers only allow microphones on HTTPS links. Open the room over HTTPS, or join without a mic."
              : "No microphone found. Plug one in, or join without a mic.",
        });
      });
    return () => {
      cancelled = true;
      if (stream && !handedOff.current) stream.getTracks().forEach((t) => t.stop());
    };
  }, [deviceId, attempt]);

  // Level meter for the preview.
  useEffect(() => {
    if (mic.kind !== "ready") return;
    const ctx = new AudioContext();
    const src = ctx.createMediaStreamSource(mic.stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    src.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    let raf = 0;
    let level = 0;
    const tick = () => {
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      const db = 20 * Math.log10(Math.sqrt(sum / buf.length) || 1e-8);
      const target = Math.min(1, Math.max(0, (db + 60) / 60));
      level = target > level ? target : level * 0.9 + target * 0.1;
      meterRef.current?.style.setProperty("--level", level.toFixed(3));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      void ctx.close();
    };
  }, [mic]);

  if (missing) return <Notice title="This room doesn't exist or has expired." body="Ask your friend for a fresh invite, or start a room of your own."><a class="btn btn-primary" href="/">Start a new room</a></Notice>;

  // A reload after a dropped connection still holds a seat the server gives back on resume.
  const full = peek !== null && peek.members >= peek.max && readResume(roomId) === null;
  if (full) {
    return (
      <Notice title="This room is full." body="Every seat is taken. Ask someone inside to make space, or start a room of your own.">
        <button class="btn" onClick={() => location.reload()}>Try again</button>
        <a class="btn btn-primary" href="/">Start a new room</a>
      </Notice>
    );
  }

  const trimmed = name.trim();
  const join = (withMic: boolean) => {
    if (!trimmed) return;
    try {
      localStorage.setItem(NAME_KEY, trimmed);
    } catch {
      // Not remembered; fine.
    }
    // The start page lists kept rooms this browser has joined, so the installed app can reopen them.
    if (peek?.permanent) rememberRoom({ id: roomId, seats: peek.max, name: peek.name ?? null });
    const stream = withMic && mic.kind === "ready" ? mic.stream : null;
    if (stream) handedOff.current = true;
    else if (mic.kind === "ready") mic.stream.getTracks().forEach((t) => t.stop());
    onJoin({ name: trimmed, mic: stream, deviceId: stream?.getAudioTracks()[0]?.getSettings().deviceId ?? deviceId, permanent: peek?.permanent === true });
  };

  const inside = peek?.members ?? 0;
  const max = peek?.max ?? 3;
  const free = max - inside;
  const lede =
    peek === null
      ? "Checking who's here."
      : peek.locked
        ? "The host locked this room. You can join once they unlock it."
        : inside === 0
          ? peek.permanent
            ? "Nobody's here yet. This link always works, so friends can bookmark it."
            : "Nobody's here yet. Join first, then send the link to your friends."
          : `${inside === 1 ? "One person is" : `${inside} people are`} inside. ${free <= 0 ? "You were just here, so try rejoining." : free === 1 ? "Yours is the last seat." : `There's room for ${free} more.`}`;

  return (
    <main class="lobby" data-screen="lobby">
      <section class="lobby-intro">
        <p class="wordmark">Streamroom</p>
        <h1 class="lobby-title">{peek?.name ?? "Pull up a seat."}</h1>
        <div class="seat-row" aria-label={`${inside} of ${max} seats taken`}>
          {Array.from({ length: max }, (_, i) => (
            <span key={i} class={`seat-dot${i < inside ? " is-taken" : ""}`} />
          ))}
        </div>
        <p class="lobby-lede">{lede}</p>
        {relayOnly && <p class="lobby-debug">Relay-only mode: all media goes through the TURN server.</p>}
      </section>

      <form
        class="lobby-panel"
        onSubmit={(e) => {
          e.preventDefault();
          join(true);
        }}
      >
        <label class="field">
          <span class="field-label">Your name</span>
          <input
            class="input"
            name="name"
            autocomplete="nickname"
            maxLength={32}
            required
            placeholder="What friends call you"
            value={name}
            onInput={(e) => setName(e.currentTarget.value)}
          />
        </label>

        <label class="field">
          <span class="field-label">Microphone</span>
          <select
            class="input"
            name="mic"
            disabled={devices.length === 0}
            value={(mic.kind === "ready" ? mic.stream.getAudioTracks()[0]?.getSettings().deviceId : null) ?? deviceId ?? ""}
            onChange={(e) => {
              picked.current = true;
              setDeviceId(e.currentTarget.value);
              setAttempt((n) => n + 1);
            }}
          >
            {devices.length === 0 &&
              (mic.kind === "ready" ? (
                // The browser didn't list its mics, but one opened: name that one.
                <option value={mic.stream.getAudioTracks()[0]?.getSettings().deviceId ?? ""}>{mic.stream.getAudioTracks()[0]?.label || "Default microphone"}</option>
              ) : (
                <option value="">{mic.kind === "asking" ? "Waiting for permission" : "No microphone"}</option>
              ))}
            {devices.map((d, i) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || `Microphone ${i + 1}`}
              </option>
            ))}
          </select>
        </label>

        {mic.kind === "blocked" ? (
          <p class="field-error" role="alert">{mic.message}</p>
        ) : (
          <div class="meter" ref={meterRef} role="presentation">
            <MicIcon />
            <div class="meter-track">
              {Array.from({ length: 16 }, (_, i) => (
                <span key={i} style={{ "--i": i / 16 }} />
              ))}
            </div>
          </div>
        )}
        <p class="field-hint">{mic.kind === "ready" ? "Say something: the bar should move." : "\u00a0"}</p>

        <div class="lobby-actions">
          <button class="btn btn-primary btn-lg" type="submit" disabled={!trimmed || mic.kind !== "ready" || peek?.locked === true}>
            Join room
          </button>
          <button class="btn btn-quiet" type="button" disabled={!trimmed || peek?.locked === true} onClick={() => join(false)}>
            Join without mic
          </button>
        </div>
      </form>
    </main>
  );
}
