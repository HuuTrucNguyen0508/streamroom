import { describe, expect, it } from "vitest";
import { diagnostics, type DiagnosticsInput } from "../src/web/rtc/diagnostics.ts";
import type { PeerStats } from "../src/web/rtc/stats.ts";

const ROOM = "Zx9QrT4mWb2KcV7nLp3sHy";
const INVITE = `https://streamroom.example/r/${ROOM}`;
const SECRETS = [
  ROOM, INVITE, "streamroom.example",
  "203.0.113.42", "198.51.100.7", "2001:db8::17", "10.0.0.5", "54321", "3478",
  "turn-user-1733700000", "s3cr3t-turn-credential", "turn:turn.example.net",
  "candidate:842163049", "peer-id-abcdef", "screen-stream-id-123",
];

// Shaped like a real sample, plus the raw values that sit beside it in the call: everything the
// snapshot must leave out is present here, in the places it could plausibly come from.
const peer = {
  peerId: "peer-id-abcdef",
  name: "Ben",
  connection: "connected",
  localCandidate: "srflx",
  remoteCandidate: "relay",
  protocol: "udp",
  rttMs: 41.734,
  availableOutKbps: 2400.6,
  iceRestarts: 1,
  streams: [
    {
      direction: "out", kind: "video", label: "screen", codec: "VP9",
      codecFormat: { mimeType: "video/VP9", clockRate: 90000, channels: null }, codecDetail: "video/VP9/90000 profile-id=0",
      width: 1920, height: 1080, fps: 29.97, bitrateKbps: 1830.44, maxBitrateKbps: 2500, packetsLost: 12, lossPercent: 0.4123,
      framesDecoded: null, framesEncoded: 900, bytes: 1_000_000, qualityLimitation: "bandwidth",
    },
    {
      direction: "in", kind: "audio", label: "voice", codec: "opus",
      codecFormat: { mimeType: "audio/opus", clockRate: 48000, channels: 2 }, codecDetail: "audio/opus/48000/2 minptime=10;useinbandfec=1",
      width: null, height: null, fps: null, bitrateKbps: 32.1, maxBitrateKbps: null, packetsLost: 0, lossPercent: 0,
      framesDecoded: null, framesEncoded: null, bytes: 50_000, qualityLimitation: null,
    },
  ],
  // Not part of PeerStats today; a future field like these must not reach the snapshot.
  localAddress: "203.0.113.42",
  localPort: 54321,
  remoteAddress: "2001:db8::17",
  candidate: "candidate:842163049 1 udp 1677729535 198.51.100.7 3478 typ srflx raddr 10.0.0.5 rport 54321",
  iceServers: [{ urls: "turn:turn.example.net:3478", username: "turn-user-1733700000", credential: "s3cr3t-turn-credential" }],
} satisfies PeerStats & Record<string, unknown>;

const input = {
  at: new Date("2026-12-09T12:00:00Z"),
  userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/150.0",
  phase: "in-call",
  relayOnly: false,
  self: { muted: true, hasMic: true, deafened: true, share: { streamId: "screen-stream-id-123", preset: "motion", hasAudio: true } },
  peers: [peer],
  roomId: ROOM,
  inviteUrl: INVITE,
} satisfies DiagnosticsInput & Record<string, unknown>;

describe("diagnostics", () => {
  it("leaves out the room, the invite, addresses, ports and TURN credentials", () => {
    const text = diagnostics(input);
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
  });

  it("omits private text even when it appears in a display name or codec parameters", () => {
    const privateText = `203.0.113.42:54321 [2001:db8::17] ${ROOM} s3cr3t-turn-credential`;
    const text = diagnostics({
      ...input,
      peers: [
        {
          ...peer, name: privateText,
          streams: peer.streams.map((s) => ({
            ...s,
            codecFormat: { ...s.codecFormat, sdpFmtpLine: `private=${privateText}` },
            codecDetail: `${s.codecDetail} private=${privateText}`,
          })),
        },
        { ...peer, name: "Ada", connection: "disconnected", streams: [] },
      ],
    });
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    expect(text).not.toContain("private=");
    expect(JSON.parse(text).friends).toMatchObject([
      { name: "Friend 1", connection: "connected" },
      { name: "Friend 2", connection: "disconnected" },
    ]);
  });

  it("keeps what helps debug a bad call", () => {
    expect(JSON.parse(diagnostics(input))).toEqual({
      at: "2026-12-09T12:00:00.000Z",
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/150.0",
      phase: "in-call",
      relayOnly: false,
      you: { muted: true, deafened: true, hasMic: true, sharing: "motion" },
      friends: [{
        name: "Friend 1",
        connection: "connected",
        route: { local: "srflx", remote: "relay", protocol: "udp" },
        rttMs: 42,
        availableOutKbps: 2401,
        iceRestarts: 1,
        streams: [
          {
            direction: "out", kind: "video", label: "screen", codec: { mimeType: "video/VP9", clockRate: 90000, channels: null },
            frame: { width: 1920, height: 1080, fps: 30 }, bitrateKbps: 1830, maxBitrateKbps: 2500,
            packetsLost: 12, lossPercent: 0.41, qualityLimitationReason: "bandwidth",
          },
          {
            direction: "in", kind: "audio", label: "voice", codec: { mimeType: "audio/opus", clockRate: 48000, channels: 2 },
            frame: null, bitrateKbps: 32, maxBitrateKbps: null, packetsLost: 0, lossPercent: 0, qualityLimitationReason: null,
          },
        ],
      }],
    });
  });
});
