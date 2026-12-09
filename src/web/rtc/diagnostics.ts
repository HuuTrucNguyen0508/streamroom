// A snapshot of a call for debugging, safe to paste anywhere. Every field is picked by name, so
// nothing new in the inputs (room ids, invite links, addresses, TURN credentials) can leak into it.

import type { MemberState } from "../../shared/protocol.ts";
import type { PeerStats, StreamStats } from "./stats.ts";

export interface DiagnosticsInput {
  at: Date;
  userAgent: string;
  phase: string;
  relayOnly: boolean;
  self: MemberState;
  peers: PeerStats[];
}

const round = (n: number | null, digits = 0): number | null => (n === null ? null : Number(n.toFixed(digits)));

function stream(s: StreamStats) {
  const codec = s.codecFormat;
  return {
    direction: s.direction,
    kind: s.kind,
    label: s.label,
    codec: codec ? { mimeType: codec.mimeType, clockRate: codec.clockRate, channels: codec.channels } : null,
    frame: s.kind === "video" ? { width: s.width, height: s.height, fps: round(s.fps, 1) } : null,
    bitrateKbps: round(s.bitrateKbps),
    maxBitrateKbps: round(s.maxBitrateKbps),
    packetsLost: s.packetsLost,
    lossPercent: round(s.lossPercent, 2),
    qualityLimitationReason: s.qualityLimitation,
  };
}

export function diagnostics({ at, userAgent, phase, relayOnly, self, peers }: DiagnosticsInput): string {
  return JSON.stringify({
    at: at.toISOString(),
    userAgent,
    phase,
    relayOnly,
    you: { muted: self.muted, deafened: self.deafened === true, hasMic: self.hasMic, sharing: self.share?.preset ?? null },
    friends: peers.map((p, index) => ({
      name: `Friend ${index + 1}`,
      connection: p.connection,
      route: { local: p.localCandidate, remote: p.remoteCandidate, protocol: p.protocol },
      rttMs: round(p.rttMs),
      availableOutKbps: round(p.availableOutKbps),
      iceRestarts: p.iceRestarts,
      streams: p.streams.map(stream),
    })),
  }, null, 2);
}
