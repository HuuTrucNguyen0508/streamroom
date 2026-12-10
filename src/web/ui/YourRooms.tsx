import { useEffect, useState } from "preact/hooks";
import { cleanName, isRoomId, parseSeats, type RoomId, type RoomPeek } from "../../shared/protocol.ts";
import { shareLink, usesShareSheet } from "./device.ts";

/** A kept room this browser has joined, so the start page (and the installed app) can reopen it. */
export interface SavedRoom { id: RoomId; seats: number; name: string | null; joinedAt: number }

const ROOMS_KEY = "streamroom:rooms";

export function savedRooms(): SavedRoom[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(ROOMS_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((r: Partial<SavedRoom>) => {
      const seats = parseSeats(r?.seats);
      return isRoomId(r?.id) && seats !== null ? [{ id: r.id, seats, name: cleanName(r.name), joinedAt: Number(r.joinedAt) || 0 }] : [];
    });
  } catch {
    return [];
  }
}

function store(rooms: SavedRoom[]): void {
  try {
    localStorage.setItem(ROOMS_KEY, JSON.stringify(rooms));
  } catch {
    // Not remembered; the room still works from its link.
  }
}

export function rememberRoom(room: Omit<SavedRoom, "joinedAt">): void {
  store([{ ...room, joinedAt: Date.now() }, ...savedRooms().filter((r) => r.id !== room.id)]);
}

function forgetRoom(id: RoomId): void {
  store(savedRooms().filter((r) => r.id !== id));
}

interface Row { id: RoomId; seats: number; name: string | null }

/**
 * Kept rooms to jump back into: the ones this browser joined, plus, for the host, every kept room on the server.
 * Each row checks who's inside, and rooms the host deleted drop out.
 */
export function YourRooms({ host }: { host: boolean }) {
  const [rows, setRows] = useState<Row[]>(savedRooms);
  const [live, setLive] = useState<Record<string, RoomPeek>>({});
  const [confirming, setConfirming] = useState<RoomId | null>(null);
  const [copied, setCopied] = useState<RoomId | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!host) return;
    fetch("/api/rooms")
      .then((r) => (r.ok ? (r.json() as Promise<{ rooms?: unknown }>) : { rooms: [] }))
      .then((b) => {
        const server = (Array.isArray(b.rooms) ? b.rooms : []).flatMap((r: Partial<Row>) => {
          const seats = parseSeats(r?.seats);
          return isRoomId(r?.id) && seats !== null ? [{ id: r.id, seats, name: cleanName(r.name) }] : [];
        });
        // Rooms this browser joined keep their recent-first order; the host's other kept rooms follow.
        setRows((mine) => [...mine, ...server.filter((s) => !mine.some((m) => m.id === s.id))]);
      })
      .catch(() => undefined);
  }, [host]);

  const ids = rows.map((r) => r.id).join();
  useEffect(() => {
    if (!ids) return;
    let alive = true;
    const check = () => {
      for (const id of ids.split(",") as RoomId[]) {
        fetch(`/api/rooms/${id}`)
          .then(async (r) => {
            if (!alive) return;
            if (r.status === 404) { forgetRoom(id); setRows((all) => all.filter((row) => row.id !== id)); return; }
            if (r.ok) { const peek = (await r.json()) as RoomPeek; if (alive) setLive((all) => ({ ...all, [id]: peek })); }
          })
          .catch(() => undefined);
      }
    };
    check();
    const t = setInterval(check, 8000);
    return () => { alive = false; clearInterval(t); };
  }, [ids]);

  if (rows.length === 0) return null;

  const link = (id: RoomId) => `${location.origin}/r/${id}`;
  const shareSheet = usesShareSheet();
  const copy = async (id: RoomId) => {
    if (shareSheet && (await shareLink(link(id))) !== "failed") return;
    try {
      await navigator.clipboard.writeText(link(id));
      setCopied(id);
      setTimeout(() => setCopied((c) => (c === id ? null : c)), 2000);
    } catch {
      window.prompt("Copy this invite link", link(id));
    }
  };
  const drop = (id: RoomId) => { forgetRoom(id); setConfirming(null); setRows(rows.filter((r) => r.id !== id)); };
  const remove = async (id: RoomId) => {
    setError("");
    const r = await fetch(`/api/rooms/${id}`, { method: "DELETE" }).catch(() => null);
    if (!r || (!r.ok && r.status !== 404)) { setError(r ? await r.text() : "Couldn't reach the server. Try again."); return; }
    drop(id);
  };

  return (
    <section class="lobby-panel rooms" aria-labelledby="rooms-label">
      <h2 class="field-label" id="rooms-label">Your rooms</h2>
      <ul class="rooms-list">
        {rows.map((row) => {
          const peek = live[row.id];
          const inside = peek?.members ?? 0;
          const seats = peek?.max ?? row.seats;
          const name = peek?.name ?? row.name;
          const status = !peek ? " " : peek.locked ? "Locked" : inside === 0 ? "Nobody's inside" : inside >= seats ? "Full" : `${inside} inside`;
          return (
            <li key={row.id} class="room-row" data-testid="your-room" data-room={row.id}>
              <div class="room-who">
                <span class="room-name">{name ?? "Kept room"}</span>
                <span class="room-live">
                  <span class="room-dots" aria-hidden="true">
                    {Array.from({ length: seats }, (_, i) => <span key={i} class={i < inside ? "is-taken" : undefined} />)}
                  </span>
                  <span>{status}</span>
                </span>
              </div>
              <a class="btn room-join" href={`/r/${row.id}${location.search}`} aria-label={`Join ${name ?? "kept room"}`}>Join</a>
              {confirming === row.id ? (
                <div class="room-more" role="group" aria-label="Confirm delete">
                  <span class="room-warn">Delete it? The link stops working for everyone.</span>
                  <button class="btn btn-sm room-delete" onClick={() => void remove(row.id)}>Delete room</button>
                  <button class="btn btn-ghost btn-sm" onClick={() => setConfirming(null)}>Cancel</button>
                </div>
              ) : (
                <div class="room-more">
                  <button class="btn btn-ghost btn-sm" onClick={() => void copy(row.id)}>{copied === row.id ? "Link copied" : shareSheet ? "Share link" : "Copy link"}</button>
                  {host
                    ? <button class="btn btn-ghost btn-sm" onClick={() => setConfirming(row.id)}>Delete</button>
                    : <button class="btn btn-ghost btn-sm" onClick={() => drop(row.id)}>Forget</button>}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {error && <p class="field-error" role="alert">{error}</p>}
    </section>
  );
}
