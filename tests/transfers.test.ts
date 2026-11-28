import { afterEach, expect, it, vi } from "vitest";
import type { FileId, FileMeta, MemberId } from "../src/shared/protocol.ts";
import { FileTransfers } from "../src/web/rtc/transfers.ts";

class Channel extends EventTarget {
  readyState = "open";
  binaryType = "arraybuffer";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror = null;
  onbufferedamountlow = null;
  sent: unknown[] = [];
  autoDrain = false;
  constructor(readonly label: string) { super(); }
  send(value: string | Uint8Array) {
    this.sent.push(value);
    this.bufferedAmount += typeof value === "string" ? value.length : value.byteLength;
    if (this.autoDrain) queueMicrotask(() => this.drain());
  }
  close() { this.readyState = "closed"; this.onclose?.(); this.dispatchEvent(new Event("close")); }
  receive(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
  drain() { this.bufferedAmount = 0; this.dispatchEvent(new Event("bufferedamountlow")); }
  rtc() { return this as unknown as RTCDataChannel; }
}
const member = "sender0001" as MemberId;
const meta: FileMeta = { id: "AAAAAAAAAAAAAAAA" as FileId, name: "f.bin", size: 64, mime: "" };
const live: FileTransfers[] = [];
afterEach(() => { for (const t of live.splice(0)) t.close(); });
function setup() {
  const opened: Channel[] = [];
  const t = new FileTransfers({open: (_, label) => { const dc = new Channel(label); opened.push(dc); return dc.rtc(); }, maxMessageSize: () => 16384, changed: () => {}});
  live.push(t);
  const ctl = new Channel("ctl");
  t.channel(member, ctl.rtc());
  return {t, ctl, opened};
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
it("rejects duplicate ctl channels even while the legitimate channel is opening", () => {
  const {t, ctl} = setup();
  t.linkClosed(member);
  ctl.readyState = "connecting";
  t.channel(member, ctl.rtc());
  const duplicate = new Channel("ctl");
  t.channel(member, duplicate.rtc());
  expect(duplicate.readyState).toBe("closed");
  expect(ctl.readyState).toBe("connecting");
});
it("holds both send slots until buffered data drains", async () => {
  const {t, ctl, opened} = setup();
  for (let i=0; i<3; i++) {
    const file = {...meta, id: `AAAAAAAAAAAAAAA${i}` as FileId};
    t.offer(file, new Blob([new Uint8Array(64)]));
    ctl.receive({t:"get",file:file.id,transfer:`attempt0000${i}`,offset:0});
  }
  await tick();
  expect(opened).toHaveLength(2);
  expect(opened.every((dc) => dc.bufferedAmount > 0)).toBe(true);
  opened[0]!.drain();
  await tick();
  expect(opened).toHaveLength(3);
});
it("cancel stops further reads and sends and aborts shared hashing after its last request", async () => {
  vi.useFakeTimers();
  try {
    const {t, ctl, opened} = setup();
    const releases: (() => void)[] = [];
    let started!: () => void;
    const readsStarted = new Promise<void>((resolve) => { started = resolve; });
    const blob = new Blob([new Uint8Array(32*1024*1024)]);
    vi.spyOn(blob, "slice").mockImplementation((start = 0, end = blob.size) => {
      const block = new Blob();
      block.arrayBuffer = () => new Promise<ArrayBuffer>((resolve) => {
        releases.push(() => resolve(new ArrayBuffer(end - start)));
        if (releases.length === 2) started();
      });
      return block;
    });
    t.offer({...meta,size:blob.size}, blob);
    ctl.receive({t:"get",file:meta.id,transfer:"attempt00001",offset:0});
    await readsStarted;
    opened[0]!.autoDrain = true;
    ctl.receive({t:"cancel",transfer:"attempt00001"});
    const before = {...t.activity};
    const sent = opened[0]!.sent.length;
    for (const release of releases) release();
    await vi.runAllTimersAsync();
    expect(t.activity).toEqual(before);
    expect(opened[0]!.sent).toHaveLength(sent);
    expect(opened[0]!.readyState).toBe("closed");
    expect(t.view().outgoing.size).toBe(0);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});
it("tells the receiver when the transfer channel can't be opened, and the receiver can try again", async () => {
  const sender = new FileTransfers({open: () => null, maxMessageSize: () => 16384, changed: () => {}});
  live.push(sender);
  const senderCtl = new Channel("ctl");
  sender.channel(member, senderCtl.rtc());
  sender.offer(meta, new Blob([new Uint8Array(64)]));
  senderCtl.receive({t:"get",file:meta.id,transfer:"attempt00000",offset:0});
  await tick();
  expect(senderCtl.sent.map((m) => JSON.parse(m as string))).toEqual([{t:"fail",transfer:"attempt00000",reason:"broken"}]);

  const {t, ctl} = setup();
  const asks = () => ctl.sent.map((m) => JSON.parse(m as string)).filter((m) => m.t === "get");
  expect(t.download(member, meta)).toBeNull();
  ctl.receive({t:"fail",transfer:asks()[0].transfer,reason:"broken"});
  expect(t.view().incoming.get(`${member}/${meta.id}`)).toEqual({phase:"failed",reason:"broken"});
  expect(t.download(member, meta)).toBeNull();
  expect(asks()).toHaveLength(2);
});
it("names the senders of downloads that aren't in the room", () => {
  const {t} = setup();
  expect(t.download(member, meta)).toBeNull();
  expect(t.absentSenders(new Set([member]))).toEqual([]);
  expect(t.absentSenders(new Set())).toEqual([member]);
});
