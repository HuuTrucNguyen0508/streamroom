import { afterEach, describe, expect, it, vi } from "vitest";
import { PeerLink } from "../src/web/rtc/peer.ts";
import type { MemberId } from "../src/shared/protocol.ts";

/** A sender whose parameters live in the "browser", read and written through get/setParameters. */
class FakeSender {
  params: { encodings: RTCRtpEncodingParameters[]; degradationPreference?: string; transactionId?: string };
  constructor(readonly track: { kind: string }, encodings: RTCRtpEncodingParameters[]) {
    this.params = { encodings: encodings.map((e) => ({ ...e })) };
  }
  getParameters() { return structuredClone(this.params); }
  async setParameters(p: FakeSender["params"]) { this.params = structuredClone(p); }
}

class FakePC {
  static last: FakePC;
  signalingState: RTCSignalingState = "stable";
  onsignalingstatechange: (() => void) | null = null;
  readonly senders: FakeSender[] = [];
  constructor() { FakePC.last = this; }
  createDataChannel() { return { addEventListener() {} }; }
  addTransceiver(track: { kind: string }, init: { sendEncodings: RTCRtpEncodingParameters[] }) {
    const sender = new FakeSender(track, init.sendEncodings);
    this.senders.push(sender);
    return { sender, currentDirection: null };
  }
  close() {}
}

afterEach(() => vi.unstubAllGlobals());

describe("pausing a sender", () => {
  const link = () => {
    vi.stubGlobal("RTCPeerConnection", FakePC);
    const events = { signal() {}, track() {}, channel() {}, change() {}, lost() {} };
    return new PeerLink("friend0001" as MemberId, false, {}, events);
  };
  const track = { kind: "video" } as MediaStreamTrack;
  const stream = {} as MediaStream;

  it("starts paused when asked, resumes without renegotiating, and keeps it after a renegotiation", async () => {
    const peer = link();
    const t = peer.addTrack(track, stream, { maxBitrate: 2_500_000, active: false });
    const sender = FakePC.last.senders[0]!;
    expect(sender.params.encodings[0]).toMatchObject({ active: false, maxBitrate: 2_500_000 });
    peer.setSendOptions(t, { maxBitrate: 2_500_000, active: true });
    await vi.waitFor(() => expect(sender.params.encodings[0]?.active).toBe(true));
    peer.setSendOptions(t, { maxBitrate: 2_500_000, active: false });
    await vi.waitFor(() => expect(sender.params.encodings[0]?.active).toBe(false));
    // A browser that resets the encoding on negotiation gets it put back once signaling is stable.
    sender.params.encodings[0]!.active = true;
    FakePC.last.onsignalingstatechange?.();
    await vi.waitFor(() => expect(sender.params.encodings[0]?.active).toBe(false));
  });

  it("sends by default", () => {
    link().addTrack(track, stream, { maxBitrate: 128_000 });
    expect(FakePC.last.senders[0]!.params.encodings[0]?.active).toBe(true);
  });

  it("retries a rejected update with a fresh transaction and without degradation preference", async () => {
    const peer = link();
    const t = peer.addTrack(track, stream, { maxBitrate: 2_500_000 });
    await Promise.resolve();
    const sender = FakePC.last.senders[0]!;
    // The browser issues a new transaction for each read after a rejection.
    let transaction = 0;
    vi.spyOn(sender, "getParameters").mockImplementation(() => ({ ...structuredClone(sender.params), transactionId: String(++transaction) }));
    const setParameters = sender.setParameters.bind(sender);
    let usedTransaction: string | undefined;
    const write = vi.spyOn(sender, "setParameters").mockImplementation(async (params) => {
      if (params.transactionId !== String(transaction) || params.transactionId === usedTransaction) throw new Error("stale transaction");
      usedTransaction = params.transactionId;
      if (params.degradationPreference) throw new Error("unsupported degradation preference");
      await setParameters(params);
    });

    peer.setSendOptions(t, { maxBitrate: 1_000_000, maxFramerate: 15, active: false, degradation: "maintain-resolution" });

    await vi.waitFor(() => expect(sender.params.encodings[0]).toMatchObject({ active: false, maxBitrate: 1_000_000, maxFramerate: 15 }));
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[0]?.[0]).toMatchObject({ transactionId: "1", degradationPreference: "maintain-resolution" });
    expect(write.mock.calls[1]?.[0]).toMatchObject({ transactionId: "2" });
    expect(write.mock.calls[1]?.[0]).not.toHaveProperty("degradationPreference");
  });
});
