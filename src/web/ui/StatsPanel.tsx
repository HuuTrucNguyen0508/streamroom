import { useEffect, useRef, useState } from "preact/hooks";
import type { Call } from "../rtc/call.ts";
import { diagnostics } from "../rtc/diagnostics.ts";
import type { PeerStats, StreamStats } from "../rtc/stats.ts";
import { CloseIcon } from "./icons.tsx";

const ROUTE: Record<string, string> = { host: "direct (LAN)", srflx: "direct (NAT)", prflx: "direct (NAT)", relay: "TURN relay" };

function fmt(n: number | null, digits = 0, unit = ""): string {
  return n === null ? "–" : `${n.toFixed(digits)}${unit}`;
}

function rate(kbps: number | null): string {
  if (kbps === null) return "–";
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(2)} Mbps` : `${kbps.toFixed(0)} kbps`;
}

export function StatsPanel({ call, onClose }: { call: Call; onClose: () => void }) {
  const [peers, setPeers] = useState<PeerStats[] | null>(null);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      const s = await call.stats().catch(() => null);
      if (alive && s) setPeers(s);
    };
    void tick();
    const t = setInterval(() => void tick(), 1000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [call]);

  const [copied, setCopied] = useState(false);
  /** The snapshot, shown to copy by hand when the clipboard is refused. */
  const [manual, setManual] = useState<string | null>(null);
  const manualRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);
  useEffect(() => {
    if (manual !== null) manualRef.current?.select();
  }, [manual]);
  const copy = async () => {
    // The panel's own last reading: sampling again now would measure bitrates over a sliver of a second.
    const sample = peers ?? (await call.stats().catch(() => []));
    const { phase, relayOnly, self } = call.view;
    const text = diagnostics({ at: new Date(), userAgent: navigator.userAgent, phase, relayOnly, self, peers: sample });
    try {
      await navigator.clipboard.writeText(text);
      setManual(null);
      setCopied(true);
    } catch {
      setManual(text);
    }
  };

  return (
    <aside class="stats" aria-label="Connection stats" data-testid="stats">
      <div class="stats-head">
        <h2 class="stats-title">Connection stats</h2>
        <div class="stats-actions">
          <button class="btn btn-ghost btn-sm" data-testid="copy-diagnostics" onClick={() => void copy()}>
            {copied ? "Copied" : "Copy diagnostics"}
          </button>
          <button class="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close stats">
            <CloseIcon width={16} height={16} />
          </button>
        </div>
        <span class="sr-only" role="status">{copied ? "Diagnostics copied" : ""}</span>
      </div>
      {manual !== null && (
        <label class="stats-manual">
          <span class="stats-manual-hint">Your browser blocked the clipboard. Select this and copy it.</span>
          <textarea ref={manualRef} class="input stats-manual-text" data-testid="diagnostics-text" readOnly rows={8} spellcheck={false} value={manual} onFocus={(e) => e.currentTarget.select()} />
        </label>
      )}
      {peers === null && <p class="stats-empty">Reading stats.</p>}
      {peers?.length === 0 && <p class="stats-empty">Stats appear once someone else joins.</p>}
      {peers?.map((p) => (
        <section class="stats-peer" key={p.peerId}>
          <h3 class="stats-peer-name">{p.name}</h3>
          <dl class="stats-route">
            <div>
              <dt>Route</dt>
              <dd data-testid="route">
                {p.localCandidate ? `${ROUTE[p.localCandidate] ?? p.localCandidate}` : p.connection}
                {p.localCandidate && <span class="stats-dim"> {p.localCandidate}/{p.remoteCandidate} {p.protocol}</span>}
              </dd>
            </div>
            <div>
              <dt>Round trip</dt>
              <dd>{fmt(p.rttMs, 0, " ms")}</dd>
            </div>
            <div>
              <dt>Upload estimate</dt>
              <dd>{rate(p.availableOutKbps)}</dd>
            </div>
          </dl>
          <table class="stats-table">
            <thead>
              <tr>
                <th scope="col">Stream</th>
                <th scope="col">Codec</th>
                <th scope="col">Video</th>
                <th scope="col">Bitrate</th>
                <th scope="col">Loss</th>
              </tr>
            </thead>
            <tbody>
              {p.streams.map((s, i) => (
                <StreamRow key={i} s={s} />
              ))}
            </tbody>
          </table>
        </section>
      ))}
    </aside>
  );
}

function StreamRow({ s }: { s: StreamStats }) {
  const video = s.kind === "video" ? `${s.width ?? "?"}×${s.height ?? "?"} @ ${fmt(s.fps)}` : "";
  return (
    <tr>
      <th scope="row">
        <span class={`dir dir-${s.direction}`}>{s.direction === "out" ? "Sending" : "Receiving"}</span> {s.label}
      </th>
      <td title={s.codecDetail ?? ""}>{s.codec ?? "–"}</td>
      <td>{video || <span class="stats-dim">audio</span>}</td>
      <td>
        {rate(s.bitrateKbps)}
        {s.maxBitrateKbps && <span class="stats-dim"> / {rate(s.maxBitrateKbps)}</span>}
        {s.qualityLimitation && s.qualityLimitation !== "none" && <span class="stats-warn"> {s.qualityLimitation}-limited</span>}
      </td>
      <td>{fmt(s.lossPercent, 1, "%")}</td>
    </tr>
  );
}
