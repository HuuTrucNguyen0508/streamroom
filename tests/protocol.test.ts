import { describe, expect, it } from "vitest";
import {
  isDeliberateLeave,
  MAX_CHAT_TEXT,
  MAX_FILE_BYTES,
  MAX_FILE_NAME,
  MAX_MESSAGE_BYTES,
  cleanFileName,
  cleanChatText,
  cleanName,
  isRoomId,
  newRoomId,
  parseClientMessage,
  parseFileMeta,
  parseSeats,
  roomIdFromInvite,
  sharePreset,
} from "../src/shared/protocol.ts";

const state = { muted: false, hasMic: true, share: null };
const room = "AAAAAAAAAAAAAAAAAAAAAA";

describe("seat counts", () => {
  it("accepts whole numbers from 2 to 10, from JSON or a query string", () => {
    expect([parseSeats(2), parseSeats(10), parseSeats("5")]).toEqual([2, 10, 5]);
    for (const bad of [1, 11, 3.5, "", "abc", null, undefined, "3e0x"]) expect(parseSeats(bad)).toBeNull();
  });
});

describe("room ids", () => {
  it("are 128-bit base64url strings", () => {
    const id = newRoomId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(isRoomId(id)).toBe(true);
    expect(new Set(Array.from({ length: 1000 }, newRoomId)).size).toBe(1000);
    expect(isRoomId("short")).toBe(false);
    expect(isRoomId(`${room}/`)).toBe(false);
  });
});

describe("roomIdFromInvite", () => {
  it("reads a pasted room code or invite link", () => {
    for (const text of [room, `  ${room}\n`, `/r/${room}`, `r/${room}/`, `https://streamroom.example/r/${room}?relay=1#x`, `Join us: https://streamroom.example/r/${room} tonight`]) {
      expect(roomIdFromInvite(text)).toBe(room);
    }
  });

  it("rejects text without a room code", () => {
    for (const text of ["", "short", "https://streamroom.example/", `https://streamroom.example/r/${room}x`]) expect(roomIdFromInvite(text)).toBeNull();
  });
});

describe("parseClientMessage", () => {
  it("accepts a valid join and cleans the name", () => {
    const msg = parseClientMessage(JSON.stringify({ t: "join", room, name: "  Ada‮  Lovelace\n", resume: null, state }));
    expect(msg).toEqual({ t: "join", room, name: "Ada Lovelace", resume: null, state });
  });

  it("rejects malformed input", () => {
    const bad = [
      "not json",
      "[]",
      JSON.stringify({ t: "nope" }),
      JSON.stringify({ t: "join", room: "x", name: "a", state }),
      JSON.stringify({ t: "join", room, name: "   ", state }),
      JSON.stringify({ t: "join", room, name: "a", state: { ...state, muted: "no" } }),
      JSON.stringify({ t: "state", state: { ...state, share: { streamId: "s", preset: "ultra", hasAudio: false } } }),
      JSON.stringify({ t: "signal", to: "abcdefghij", data: {} }),
      JSON.stringify({ t: "signal", to: "abcdefghij", data: { description: { type: "evil", sdp: "" } } }),
      JSON.stringify({ t: "lock", locked: "yes" }),
    ];
    for (const raw of bad) expect(parseClientMessage(raw), raw).toBeNull();
  });

  const legacyShare = { streamId: "s", preset: "text", hasAudio: false } as const;
  const parseShare = (share: unknown) => parseClientMessage(JSON.stringify({ t: "state", state: { ...state, share } }));

  it("preserves a legacy share and reads its fallback preset", () => {
    expect(parseShare(legacyShare)).toEqual({ t: "state", state: { ...state, share: legacyShare } });
    expect(sharePreset(legacyShare)).toBe("text");
  });

  it("preserves an exact quality and prefers it over the legacy preset", () => {
    const share = { ...legacyShare, quality: "saver" } as const;
    expect(parseShare(share)).toEqual({ t: "state", state: { ...state, share } });
    expect(parseShare({ ...legacyShare, quality: "text" })).toEqual({ t: "state", state: { ...state, share: { ...legacyShare, quality: "text" } } });
    expect(sharePreset(share)).toBe("saver");
  });

  it("reads a share from a newer release, which tabs see unparsed, at a preset this build knows", () => {
    expect(sharePreset({ ...legacyShare, quality: "ultra" } as unknown as typeof legacyShare)).toBe("text");
    expect(sharePreset({ ...legacyShare, preset: "max", quality: "ultra" } as unknown as typeof legacyShare)).toBe("max");
    expect(sharePreset({ ...legacyShare, preset: "hyper" } as unknown as typeof legacyShare)).toBe("text");
  });

  it("drops unknown optional quality values and keeps the share", () => {
    for (const quality of ["ultra", 1, null]) {
      expect(parseShare({ ...legacyShare, quality })).toEqual({ t: "state", state: { ...state, share: legacyShare } });
    }
  });

  it("rejects Saver in the legacy preset field", () => {
    expect(parseShare({ ...legacyShare, preset: "saver", quality: "saver" })).toBeNull();
  });

  it("rejects oversized messages", () => {
    const big = JSON.stringify({ t: "signal", to: "abcdefghij", data: { description: { type: "offer", sdp: "x".repeat(MAX_MESSAGE_BYTES) } } });
    expect(parseClientMessage(big)).toBeNull();
  });

  it("drops unknown fields from signals", () => {
    const msg = parseClientMessage(JSON.stringify({ t: "signal", to: "abcdefghij", data: { description: { type: "offer", sdp: "v=0", x: 1 }, extra: true } }));
    expect(msg).toEqual({ t: "signal", to: "abcdefghij", data: { description: { type: "offer", sdp: "v=0" } } });
  });

  it("limits names to 32 characters", () => {
    expect(cleanName("x".repeat(50))).toHaveLength(32);
  });

  it("replaces lone UTF-16 surrogates in names with U+FFFD while keeping valid surrogate pairs", () => {
    expect(cleanName("Alice\ud800")).toBe("Alice\ufffd");
    expect(cleanName("\udc00Bob\ud800x")).toBe("\ufffdBob\ufffdx");
    expect(cleanName("Ada😀\ud800")).toBe("Ada😀\ufffd");
  });

  it("parses valid split metadata on board updates and rejects malformed split metadata", () => {
    const valid = parseClientMessage(JSON.stringify({
      t: "board", seq: 1, generation: 0, update: "AAA=", split: { id: "split_1234", index: 0, count: 3 },
    }));
    expect(valid).toEqual({
      t: "board", seq: 1, generation: 0, update: "AAA=", split: { id: "split_1234", index: 0, count: 3 },
    });
    const bad = [
      { id: "short", index: 0, count: 2 },
      { id: "bad space!", index: 0, count: 2 },
      { id: "split_1234", index: -1, count: 2 },
      { id: "split_1234", index: 2, count: 2 },
      { id: "split_1234", index: 0, count: 1 },
      { id: "split_1234", index: 0, count: 33 },
      "not-an-object",
    ];
    for (const split of bad) {
      expect(parseClientMessage(JSON.stringify({ t: "board", seq: 1, generation: 0, update: "AAA=", split }))).toBeNull();
    }
  });
});

describe("chat messages", () => {
  const file = { id: "AAAAAAAAAAAAAAAA", name: "notes.txt", size: 12, mime: "text/plain" };
  const chat = (body: unknown) => parseClientMessage(JSON.stringify({ t: "chat", body }));

  it("keeps newlines and strips other control and bidi characters from text", () => {
    expect(chat({ kind: "text", text: "  hi\r\nthere\u0007‮!\tcode " })).toEqual({ t: "chat", body: { kind: "text", text: "hi\nthere!\tcode" } });
  });

  it("refuses empty and overlong text instead of truncating it", () => {
    expect(chat({ kind: "text", text: " \u0000 " })).toBeNull();
    expect(chat({ kind: "text", text: "x".repeat(MAX_CHAT_TEXT) })).toEqual({ t: "chat", body: { kind: "text", text: "x".repeat(MAX_CHAT_TEXT) } });
    expect(chat({ kind: "text", text: "x".repeat(MAX_CHAT_TEXT + 1) })).toBeNull();
  });

  it("accepts file metadata and makes the name safe to save under", () => {
    expect(chat({ kind: "file", file: { ...file, name: "../a/b\\c‮.exe", extra: 1 } })).toEqual({
      t: "chat",
      body: { kind: "file", file: { ...file, name: ".._a_b_c.exe" } },
    });
    expect(chat({ kind: "file", file: { ...file, mime: "" } })).toEqual({ t: "chat", body: { kind: "file", file: { ...file, mime: "" } } });
    expect(parseFileMeta({ ...file, size: MAX_FILE_BYTES })?.size).toBe(MAX_FILE_BYTES);
    expect(cleanFileName("é".repeat(300))).toHaveLength(MAX_FILE_NAME);
  });

  it("rejects malformed file metadata", () => {
    const bad = [
      { ...file, id: "short" },
      { ...file, name: "" },
      { ...file, name: ".." },
      { ...file, name: 5 },
      { ...file, size: 0 },
      { ...file, size: 1.5 },
      { ...file, size: MAX_FILE_BYTES + 1 },
      { ...file, size: "12" },
      { ...file, mime: "text/html; charset=x" },
      { ...file, mime: "x".repeat(128) },
    ];
    for (const meta of bad) expect(chat({ kind: "file", file: meta }), JSON.stringify(meta)).toBeNull();
    expect(chat({ kind: "image", file })).toBeNull();
    expect(chat("hi")).toBeNull();
  });
});

 it("strips invisible file-name spoofing and collapses excess blank lines", () => {
   const hidden = "\u200b\u2028\u2029\u2800\u3164\u115f\u1160\uffa0";
   expect(cleanName(`A${hidden}da`)).toBe("Ada");
   expect(parseClientMessage(JSON.stringify({t:"chat", body:{kind:"file",file:{id:"AAAAAAAAAAAAAAAA",name:`photo${hidden}.exe`,size:1,mime:""}}}))).toMatchObject({body:{file:{name:"photo.exe"}}});
   expect(parseClientMessage(JSON.stringify({t:"chat",body:{kind:"text",text:`one${hidden}\n\n\n\n\n\ttwo`}}))).toMatchObject({body:{text:"one\n\n\n\ttwo"}});
 });


it("preserves emoji sequences and Persian joining characters", () => {
  for (const text of ["👨‍👩‍👧", "❤️", "1️⃣", "🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}", "می‌خواهم"]) {
    expect(cleanChatText(text)).toBe(text);
    expect(cleanName(text)).toBe(text);
    expect(cleanFileName(text + ".txt")).toBe(text + ".txt");
  }
  expect(cleanFileName("invoice.pdf" + "⠀".repeat(200) + ".exe")).toBe("invoice.pdf.exe");
});

describe("deafened state", () => {
  const state = { muted: true, hasMic: true, share: null };
  const parse = (extra: object) => {
    const msg = parseClientMessage(JSON.stringify({ t: "state", state: { ...state, ...extra } }));
    return msg?.t === "state" ? msg.state : null;
  };
  it("passes deafened through, and leaves it out when false or missing", () => {
    expect(parse({ deafened: true })).toEqual({ ...state, deafened: true });
    expect(parse({ deafened: false })).toEqual(state);
    expect(parse({})).toEqual(state);
  });
  it("reads deafened without muted as not deafened", () => {
    expect(parse({ muted: false, deafened: true })).toEqual({ ...state, muted: false });
  });
  it("rejects a deafened that isn't a boolean", () => {
    expect(parse({ deafened: "yes" })).toBeNull();
  });
});

describe("watching state", () => {
  const state = { muted: false, hasMic: true, share: null };
  const parse = (extra: object) => {
    const msg = parseClientMessage(JSON.stringify({ t: "state", state: { ...state, ...extra } }));
    return msg?.t === "state" ? msg.state : null;
  };
  it("passes a stream id or null through, and leaves it out when missing (an older client)", () => {
    expect(parse({ watching: "{5f0c-stream}" })).toEqual({ ...state, watching: "{5f0c-stream}" });
    expect(parse({ watching: null })).toEqual({ ...state, watching: null });
    expect(parse({})).toEqual(state);
    expect(parse({})).not.toHaveProperty("watching");
  });
  it("rejects a watching that isn't a stream id", () => {
    for (const watching of [7, true, {}, ["x"], "", "x".repeat(129)]) expect(parse({ watching })).toBeNull();
    expect(parse({ watching: "x".repeat(128) })).toEqual({ ...state, watching: "x".repeat(128) });
  });
  it("keeps it through a join", () => {
    const msg = parseClientMessage(JSON.stringify({ t: "join", room: "AAAAAAAAAAAAAAAAAAAAAA", name: "Ada", resume: null, state: { ...state, watching: "s1" } }));
    expect(msg).toMatchObject({ t: "join", state: { watching: "s1" } });
  });
});

describe("kept ids and sessions", () => {
  const state = { muted: false, hasMic: true, share: null };
  it("reads join.keep only when it is exactly true", () => {
    const join = (keep: unknown) => parseClientMessage(JSON.stringify({ t: "join", room: "AAAAAAAAAAAAAAAAAAAAAA", name: "Ada", resume: null, state, keep }));
    expect(join(true)).toMatchObject({ keep: true });
    expect(join("yes")).not.toHaveProperty("keep");
    expect(join(undefined)).not.toHaveProperty("keep");
  });
  it("reads a signal's session only when it looks like an id", () => {
    const sig = (session: unknown) => parseClientMessage(JSON.stringify({ t: "signal", to: "member0001", data: { candidate: { candidate: "x" } }, session }));
    expect(sig("session0001")).toMatchObject({ session: "session0001" });
    expect(sig("../bad")).not.toHaveProperty("session");
  });
});

describe("remove", () => {
  it("names a member id and nothing else", () => {
    expect(parseClientMessage(JSON.stringify({ t: "remove", id: "abcdefgh12" }))).toEqual({ t: "remove", id: "abcdefgh12" });
    expect(parseClientMessage(JSON.stringify({ t: "remove", id: "abcdefgh12", extra: 1 }))).toEqual({ t: "remove", id: "abcdefgh12" });
    for (const id of [undefined, null, 3, "", "short", "has spaces in it", "x".repeat(33)]) {
      expect(parseClientMessage(JSON.stringify({ t: "remove", id }))).toBeNull();
    }
  });
});

describe("isDeliberateLeave", () => {
  it("is Leave (1000/bye) or a closed or reloaded tab (1001), never a drop", () => {
    expect(isDeliberateLeave(1000, "bye")).toBe(true);
    expect(isDeliberateLeave(1001, "")).toBe(true);
    expect(isDeliberateLeave(1006, "")).toBe(false);
    expect(isDeliberateLeave(1000, "")).toBe(false);
    expect(isDeliberateLeave(4000, "replaced")).toBe(false);
  });
});
