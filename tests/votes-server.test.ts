import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { Rooms, type Effect } from "../src/server/rooms.ts";
import { BOARD_COMPACT_POSITION, fromBase64, toBase64 } from "../src/shared/board.ts";
import { parseClientMessage, RESUME_GRACE_MS, type BoardReply, type MemberState, type RoomId } from "../src/shared/protocol.ts";
import { BALLOT_PREFIX, MAX_VOTES, MAX_VOTE_BALLOTS, MAX_VOTE_OPTION, MAX_VOTE_QUESTION, voterKey } from "../src/shared/votes.ts";

const ROOM = "AAAAAAAAAAAAAAAAAAAAAA" as RoomId;
const OTHER_ROOM = "BBBBBBBBBBBBBBBBBBBBBB" as RoomId;
const state: MemberState = { muted: false, hasMic: true, share: null };

/** A 22-character voter secret. */
const secret = (who: string) => `${who}${"_".repeat(22)}`.slice(0, 22);
const key = (who: string) => voterKey(ROOM, secret(who));

/** Friends who write raw Yjs changes straight to a real Rooms, each keeping a copy of the board. */
function server(step = 1000) {
  let t = 0;
  const rooms = new Rooms({ now: () => (t += step), maxMembers: 10 });
  const people = new Map<string, { conn: string; doc: Y.Doc; generation: number; seq: number; resume: string }>();

  const reset = (conn: string, board: string, generation: number) => {
    const p = people.get(conn)!;
    p.doc.destroy();
    p.doc = new Y.Doc();
    Y.applyUpdate(p.doc, fromBase64(board)!);
    p.generation = generation;
  };

  const deliver = (effects: Effect[]) => {
    for (const e of effects) {
      if (e.kind !== "send") continue;
      const p = people.get(e.to);
      if (!p) continue;
      if (e.msg.t === "board") Y.applyUpdate(p.doc, fromBase64(e.msg.update)!);
      if (e.msg.t === "board-snapshot") reset(e.to, e.msg.board, e.msg.generation);
    }
  };

  return {
    rooms,
    deliver,
    advance(ms: number) { t += ms; },
    /** Joins as `name`, with a voter secret unless `voter` is null. */
    join(name: string, voter: string | null = name, conn = name.toLowerCase(), resume: string | null = null, keep = false) {
      const r = rooms.join(conn, ROOM, name, state, resume, keep, undefined, voter === null ? undefined : secret(voter));
      const joined = r.effects.find((e) => e.kind === "send" && e.to === conn && e.msg.t === "joined");
      if (!r.ok || joined?.kind !== "send" || joined.msg.t !== "joined") throw new Error("join failed");
      people.set(conn, { conn, doc: new Y.Doc(), generation: 0, seq: 0, resume: joined.msg.resume });
      reset(conn, joined.msg.board, joined.msg.boardGeneration);
      deliver(r.effects.filter((e) => e !== joined));
      return conn;
    },
    resumeOf: (conn: string) => people.get(conn)!.resume,
    doc: (conn: string) => people.get(conn)!.doc,
    /** Makes a change on `conn`'s copy and sends it. A refused change leaves the copy as the server has it. */
    write(conn: string, change: (doc: Y.Doc) => void): BoardReply {
      const p = people.get(conn)!;
      const updates: Uint8Array[] = [];
      const capture = (u: Uint8Array) => updates.push(u);
      p.doc.on("update", capture);
      p.doc.transact(() => change(p.doc));
      p.doc.off("update", capture);
      if (updates.length === 0) throw new Error("no change");
      const effects = rooms.board(conn, { t: "board", seq: ++p.seq, generation: p.generation, update: toBase64(Y.mergeUpdates(updates)) });
      const reply = effects.find((e) => e.kind === "send" && e.to === conn && e.msg.t === "board-reply");
      deliver(effects.filter((e) => e !== reply));
      if (!reply) {
        // Compaction answers with a snapshot to everyone instead.
        if (effects.some((e) => e.kind === "send" && e.msg.t === "board-snapshot")) return { t: "board-reply", seq: p.seq, code: "ok" };
        throw new Error("no reply");
      }
      if (reply.kind !== "send" || reply.msg.t !== "board-reply") throw new Error("no reply");
      const msg = reply.msg;
      if ("board" in msg) reset(conn, msg.board, msg.generation);
      return msg;
    },
  };
}

const votes = (doc: Y.Doc) => doc.getArray<Y.Map<unknown>>("votes");
const find = (doc: Y.Doc, id: string) => votes(doc).toArray().find((v) => v.get("id") === id)!;

function voteMap(fields: Record<string, unknown>): Y.Map<unknown> {
  const map = new Y.Map<unknown>();
  for (const [k, v] of Object.entries(fields)) map.set(k, v);
  return map;
}

const OPTIONS = [{ id: "a", text: "Pizza" }, { id: "b", text: "Tacos" }];

function newVote(who: string, name: string, fields: Record<string, unknown> = {}) {
  return voteMap({ id: "v1", question: "Pizza or tacos?", options: OPTIONS, creator: key(who), by: name, closed: false, closedBy: null, ...fields });
}

const ok = (reply: BoardReply) => expect(reply).toMatchObject({ code: "ok" });
const refused = (reply: BoardReply, message?: string) => {
  expect(reply.code).toMatch(/^board_(invalid|full)$/);
  if (message) expect(reply).toMatchObject({ message });
};

/** Ada starts "Pizza or tacos?"; Ben and Cy are in the room too. Ada joined first, so she's the host. */
function started() {
  const s = server();
  const ada = s.join("Ada");
  const ben = s.join("Ben");
  const cy = s.join("Cy");
  ok(s.write(ben, (doc) => votes(doc).push([newVote("Ben", "Ben")])));
  return { s, ada, ben, cy };
}

describe("voter keys", () => {
  it("hashes the browser's secret per room, so a key in one board names nobody elsewhere", () => {
    expect(voterKey(ROOM, secret("ada"))).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(voterKey(ROOM, secret("ada"))).toBe(voterKey(ROOM, secret("ada")));
    expect(voterKey(ROOM, secret("ada"))).not.toBe(voterKey(OTHER_ROOM, secret("ada")));
    expect(voterKey(ROOM, secret("ada"))).not.toBe(voterKey(ROOM, secret("ben")));
  });

  it("accepts a voter secret on join and rejects a malformed one", () => {
    const join = { t: "join", room: ROOM, name: "Ada", resume: null, state };
    expect(parseClientMessage(JSON.stringify({ ...join, voter: secret("ada") }))).toEqual({ ...join, voter: secret("ada") });
    expect(parseClientMessage(JSON.stringify({ ...join, voter: "short" }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ ...join, voter: 7 }))).toBeNull();
  });
});

const ballot = (option: string, name: string, ver = "ver123456789") => ({ option, name, ver });

describe("vote authorship on the server", () => {
  it("lets anyone start a vote under their own key and name", () => {
    const { s, ada } = started();
    expect(find(s.doc(ada), "v1").get("question")).toBe("Pizza or tacos?");
  });

  it("refuses a vote started under someone else's key or name", () => {
    const s = server();
    const ada = s.join("Ada");
    s.join("Ben");
    refused(s.write(ada, (doc) => votes(doc).push([newVote("Ben", "Ada")])));
    refused(s.write(ada, (doc) => votes(doc).push([newVote("Ada", "Ben")])));
    refused(s.write(ada, (doc) => votes(doc).push([newVote("Ada", "Ada", { closed: true, closedBy: "Ada" })])));
    refused(s.write(ada, (doc) => votes(doc).push([newVote("Ada", "Ada", { [BALLOT_PREFIX + key("Ben")]: ballot("a", "Ben") })])));
    ok(s.write(ada, (doc) => votes(doc).push([newVote("Ada", "Ada", { [BALLOT_PREFIX + key("Ada")]: ballot("a", "Ada") })])));
  });

  it("refuses votes from a member who joined without a voter secret", () => {
    const s = server();
    const old = s.join("Old", null);
    refused(s.write(old, (doc) => votes(doc).push([newVote("Old", "Old")])));
  });

  it("counts two ballots made at the same moment", () => {
    const { s, ben, cy } = started();
    // Both build on the same board, then send.
    const benDoc = s.doc(ben);
    const cyDoc = s.doc(cy);
    const benUpdate: Uint8Array[] = [];
    const cyUpdate: Uint8Array[] = [];
    benDoc.on("update", (u: Uint8Array) => benUpdate.push(u));
    cyDoc.on("update", (u: Uint8Array) => cyUpdate.push(u));
    find(benDoc, "v1").set(BALLOT_PREFIX + key("Ben"), ballot("a", "Ben"));
    find(cyDoc, "v1").set(BALLOT_PREFIX + key("Cy"), ballot("b", "Cy"));
    expect(s.rooms.board(ben, { t: "board", seq: 10, generation: 0, update: toBase64(benUpdate[0]!) }).at(-1)).toMatchObject({ msg: { code: "ok" } });
    expect(s.rooms.board(cy, { t: "board", seq: 10, generation: 0, update: toBase64(cyUpdate[0]!) }).at(-1)).toMatchObject({ msg: { code: "ok" } });
    const vote = find(s.doc(s.join("Dee")), "v1");
    expect(vote.get(BALLOT_PREFIX + key("Ben"))).toEqual(ballot("a", "Ben"));
    expect(vote.get(BALLOT_PREFIX + key("Cy"))).toEqual(ballot("b", "Cy"));
  });

  it("lets a voter change and take back only their own ballot", () => {
    const { s, ada, cy } = started();
    ok(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), ballot("a", "Cy"))));
    ok(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), ballot("b", "Cy", "ver987654321"))));
    ok(s.write(ada, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Ada"), ballot("a", "Ada"))));
    // Not someone else's: not by setting it, not by deleting it, not by copying it as it stands.
    refused(s.write(ada, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), ballot("a", "Cy"))));
    refused(s.write(ada, (doc) => find(doc, "v1").delete(BALLOT_PREFIX + key("Cy"))));
    refused(s.write(ada, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), ballot("b", "Cy", "ver987654321"))));
    // Not under someone else's name, nor a key nobody has.
    refused(s.write(ada, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Ada"), ballot("b", "Cy"))));
    refused(s.write(ada, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Zed"), ballot("b", "Ada"))));
    ok(s.write(cy, (doc) => find(doc, "v1").delete(BALLOT_PREFIX + key("Cy"))));
    expect(find(s.doc(ada), "v1").get(BALLOT_PREFIX + key("Cy"))).toBeUndefined();
    expect(find(s.doc(ada), "v1").get(BALLOT_PREFIX + key("Ada"))).toEqual(ballot("a", "Ada"));
  });

  it("refuses a ballot deleted through a raw delete set aimed at another voter's item", () => {
    const { s, ada, cy } = started();
    ok(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), ballot("a", "Cy"))));
    // Ada's update carries only a delete set for Cy's item: no struct of her own at all.
    const raw = new Y.Doc();
    Y.applyUpdate(raw, Y.encodeStateAsUpdate(s.doc(ada)));
    const parts: Uint8Array[] = [];
    raw.on("update", (u: Uint8Array) => parts.push(u));
    find(raw, "v1").delete(BALLOT_PREFIX + key("Cy"));
    expect(Y.decodeUpdate(parts[0]!).structs).toHaveLength(0);
    const reply = s.rooms.board(ada, { t: "board", seq: 50, generation: 0, update: toBase64(parts[0]!) }).at(-1);
    expect(reply).toMatchObject({ msg: { code: "board_invalid" } });
  });

  it("lets only the starter or the host close a vote, keeps it closed, and freezes its ballots", () => {
    const { s, ada, ben, cy } = started();
    ok(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), ballot("a", "Cy"))));
    refused(s.write(cy, (doc) => { find(doc, "v1").set("closed", true); find(doc, "v1").set("closedBy", "Cy"); }), "Only the person who started a vote, or the host, can close it.");
    // The starter closes it, under their own name only.
    refused(s.write(ben, (doc) => { find(doc, "v1").set("closed", true); find(doc, "v1").set("closedBy", "Ada"); }));
    ok(s.write(ben, (doc) => { find(doc, "v1").set("closed", true); find(doc, "v1").set("closedBy", "Ben"); }));
    refused(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), ballot("b", "Cy"))), "That vote has closed.");
    refused(s.write(cy, (doc) => find(doc, "v1").delete(BALLOT_PREFIX + key("Cy"))), "That vote has closed.");
    refused(s.write(ada, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Ada"), ballot("b", "Ada"))), "That vote has closed.");
    refused(s.write(ben, (doc) => { find(doc, "v1").set("closed", false); find(doc, "v1").set("closedBy", null); }));
    void ada;
  });

  it("lets the host close someone else's vote", () => {
    const { s, ada } = started();
    ok(s.write(ada, (doc) => { find(doc, "v1").set("closed", true); find(doc, "v1").set("closedBy", "Ada"); }));
  });

  it("never changes a vote's question, options or starter", () => {
    const { s, ben } = started();
    refused(s.write(ben, (doc) => find(doc, "v1").set("question", "Pizza or sushi?")));
    refused(s.write(ben, (doc) => find(doc, "v1").set("options", [{ id: "a", text: "Pizza" }, { id: "b", text: "Sushi" }])));
    refused(s.write(ben, (doc) => find(doc, "v1").set("by", "Ada")));
  });

  it("lets only the starter or the host remove an open vote, and anyone remove a closed one", () => {
    const { s, ada, ben, cy } = started();
    refused(s.write(cy, (doc) => votes(doc).delete(0, 1)), "Only the person who started a vote, or the host, can remove it while it's open.");
    // A copy that looks the same is still a removal: friends' ballots in flight would land in the original.
    refused(s.write(cy, (doc) => {
      const copy = voteMap(find(doc, "v1").toJSON());
      votes(doc).delete(0, 1);
      votes(doc).insert(0, [copy]);
    }));
    // Nor a fresh vote under the same id that names the copier as its starter and drops the ballots.
    ok(s.write(ada, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Ada"), ballot("a", "Ada"))));
    refused(s.write(cy, (doc) => {
      votes(doc).delete(0, 1);
      votes(doc).insert(0, [newVote("Cy", "Cy")]);
    }), "Only the person who started a vote, or the host, can remove it while it's open.");
    expect(find(s.doc(ada), "v1").get("by")).toBe("Ben");
    ok(s.write(ben, (doc) => { find(doc, "v1").set("closed", true); find(doc, "v1").set("closedBy", "Ben"); }));
    ok(s.write(cy, (doc) => votes(doc).delete(0, 1)));
    expect(votes(s.doc(ben)).length).toBe(0);
  });

  it("lets the host remove an open vote", () => {
    const { s, ada } = started();
    ok(s.write(ada, (doc) => votes(doc).delete(0, 1)));
  });

  it("does not let one member exhaust a room-wide vote history cap", () => {
    const s = server(0);
    const ada = s.join("Ada");
    const ben = s.join("Ben");
    // Ben creates and removes 4,100 distinct polls (past the old 4,096 room-wide cap).
    for (let batch = 0; batch < 410; batch++) {
      s.advance(10_000);
      ok(s.write(ben, (doc) => {
        votes(doc).push(Array.from({ length: MAX_VOTES }, (_, i) => newVote("Ben", "Ben", { id: `churn-${batch}-${i}` })));
      }));
      ok(s.write(ben, (doc) => {
        votes(doc).delete(0, MAX_VOTES);
      }));
    }
    // Ada can still start a new vote afterward.
    s.advance(10_000);
    ok(s.write(ada, (doc) => votes(doc).push([newVote("Ada", "Ada", { id: "after-churn" })])));
    expect(find(s.doc(ben), "after-churn").get("question")).toBe("Pizza or tacos?");
  });
});

describe("vote shapes on the server", () => {
  const bad: [string, Record<string, unknown>][] = [
    ["an unknown field", { color: "red" }],
    ["a missing field", { closedBy: undefined }],
    ["an empty question", { question: "  " }],
    ["a question on two lines", { question: "Pizza\nor tacos?" }],
    ["an overlong question", { question: "q".repeat(MAX_VOTE_QUESTION + 1) }],
    ["one option", { options: [{ id: "a", text: "Pizza" }] }],
    ["seven options", { options: "abcdefg".split("").map((id) => ({ id, text: id })) }],
    ["repeated option ids", { options: [{ id: "a", text: "Pizza" }, { id: "a", text: "Tacos" }] }],
    ["an overlong option", { options: [{ id: "a", text: "o".repeat(MAX_VOTE_OPTION + 1) }, { id: "b", text: "Tacos" }] }],
    ["an option with an extra field", { options: [{ id: "a", text: "Pizza", x: 1 }, { id: "b", text: "Tacos" }] }],
    ["options as a string", { options: "Pizza,Tacos" }],
    ["a malformed creator", { creator: "me" }],
    ["closed as a string", { closed: "no" }],
    ["closed without who closed it", { closed: true, closedBy: null }],
    ["an empty id", { id: "" }],
  ];
  for (const [what, fields] of bad) {
    it(`refuses a vote with ${what}`, () => {
      const s = server();
      const ada = s.join("Ada");
      const vote = newVote("Ada", "Ada", fields);
      if ("closedBy" in fields && fields.closedBy === undefined) vote.delete("closedBy");
      refused(s.write(ada, (doc) => votes(doc).push([vote])));
      expect(votes(s.doc(ada)).length).toBe(0);
    });
  }

  it("refuses ballots for an option the vote doesn't have, or in the wrong shape", () => {
    const { s, cy } = started();
    refused(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), ballot("z", "Cy"))));
    refused(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), "a")));
    refused(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), { option: "a", name: "Cy" })));
    refused(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), { option: "a", name: "Cy", ver: "short" })));
    refused(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), { option: "a", name: "Cy", ver: "bad space!" })));
    refused(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), { option: "a", name: "Cy", ver: 12345678 })));
    refused(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), { option: "a", name: "Cy", ver: "ver123456789", extra: true })));
    refused(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), new Y.Map())));
    refused(s.write(cy, (doc) => find(doc, "v1").set(`${BALLOT_PREFIX}short`, ballot("a", "Cy"))));
  });

  it("refuses votes that aren't maps, entries on the votes root, and votes sharing an id", () => {
    const s = server();
    const ada = s.join("Ada");
    refused(s.write(ada, (doc) => votes(doc).push(["Pizza or tacos?" as unknown as Y.Map<unknown>])));
    refused(s.write(ada, (doc) => doc.getMap("votes-as-map").set("x", 1)));
    refused(s.write(ada, (doc) => votes(doc).push([newVote("Ada", "Ada"), newVote("Ada", "Ada")])));
    refused(s.write(ada, (doc) => { const v = newVote("Ada", "Ada"); v.set("question", new Y.Text("Pizza?") as unknown as string); votes(doc).push([v]); }));
  });

  it(`holds ${MAX_VOTES} votes`, () => {
    const s = server();
    const ada = s.join("Ada");
    for (let i = 0; i < MAX_VOTES; i++) ok(s.write(ada, (doc) => votes(doc).push([newVote("Ada", "Ada", { id: `v${i}` })])));
    const reply = s.write(ada, (doc) => votes(doc).push([newVote("Ada", "Ada", { id: "one-more" })]));
    expect(reply).toMatchObject({ code: "board_full", message: `The board holds up to ${MAX_VOTES} votes.` });
  });

  it(`holds ${MAX_VOTE_BALLOTS} ballots a vote`, () => {
    const s = server(0);
    const ada = s.join("Ada");
    // Reachable during rapid drop-and-replace within one resume grace window.
    ok(s.write(ada, (doc) => votes(doc).push([newVote("Ada", "Ada")])));
    for (let i = 0; i <= MAX_VOTE_BALLOTS; i++) {
      const name = `V${i}`;
      const conn = s.join(name);
      const reply = s.write(conn, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key(name), ballot("a", name)));
      if (i < MAX_VOTE_BALLOTS) ok(reply);
      else expect(reply).toMatchObject({ code: "board_full" });
      s.deliver(s.rooms.leave(conn));
    }
  });
});

describe("leaving withdraws open votes", () => {
  it("withdraws open ballots on deliberate leave while keeping closed votes frozen", () => {
    const s = server(0);
    const ada = s.join("Ada");
    const ben = s.join("Ben");
    const cy = s.join("Cy");
    ok(s.write(ada, (doc) => votes(doc).push([newVote("Ada", "Ada", { id: "open" }), newVote("Ada", "Ada", { id: "closed" })])));
    ok(s.write(cy, (doc) => {
      find(doc, "open").set(BALLOT_PREFIX + key("Cy"), ballot("a", "Cy"));
      find(doc, "closed").set(BALLOT_PREFIX + key("Cy"), ballot("b", "Cy"));
    }));
    ok(s.write(ada, (doc) => {
      find(doc, "closed").set("closed", true);
      find(doc, "closed").set("closedBy", "Ada");
    }));

    s.deliver(s.rooms.leave(cy, true));
    for (const conn of [ada, ben]) {
      expect(find(s.doc(conn), "open").get(BALLOT_PREFIX + key("Cy"))).toBeUndefined();
      expect(find(s.doc(conn), "closed").get(BALLOT_PREFIX + key("Cy"))).toEqual(ballot("b", "Cy"));
    }
    const fresh = s.join("Dee");
    expect(find(s.doc(fresh), "open").get(BALLOT_PREFIX + key("Cy"))).toBeUndefined();
    expect(find(s.doc(fresh), "closed").get(BALLOT_PREFIX + key("Cy"))).toEqual(ballot("b", "Cy"));
  });

  it("keeps an open ballot across a brief drop within resume grace, and withdraws it once grace expires", () => {
    const s = server(0);
    const ada = s.join("Ada");
    const cy = s.join("Cy");
    ok(s.write(ada, (doc) => votes(doc).push([newVote("Ada", "Ada", { id: "v1" })])));
    ok(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), ballot("a", "Cy"))));

    // Unclean drop: within resume grace, ballot stays.
    s.deliver(s.rooms.leave(cy, false));
    s.advance(RESUME_GRACE_MS - 1);
    s.deliver(s.rooms.sweep());
    expect(find(s.doc(ada), "v1").get(BALLOT_PREFIX + key("Cy"))).toEqual(ballot("a", "Cy"));

    // Once grace expires, sweep withdraws it and broadcasts to everyone.
    s.advance(2);
    s.deliver(s.rooms.sweep());
    expect(find(s.doc(ada), "v1").get(BALLOT_PREFIX + key("Cy"))).toBeUndefined();
  });

  it("withdraws expired away ballots before a close freezes the poll", () => {
    const s = server(0);
    const ada = s.join("Ada");
    const cy = s.join("Cy");
    ok(s.write(ada, (doc) => votes(doc).push([newVote("Ada", "Ada", { id: "v1" })])));
    ok(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), ballot("a", "Cy"))));

    s.deliver(s.rooms.leave(cy, false));
    s.advance(RESUME_GRACE_MS + 1);
    // Even without an explicit sweep(), closing the vote prunes expired departures first.
    ok(s.write(ada, (doc) => {
      find(doc, "v1").set("closed", true);
      find(doc, "v1").set("closedBy", "Ada");
    }));
    expect(find(s.doc(ada), "v1").get(BALLOT_PREFIX + key("Cy"))).toBeUndefined();
    const fresh = s.join("Fresh");
    expect(find(s.doc(fresh), "v1").get(BALLOT_PREFIX + key("Cy"))).toBeUndefined();
  });

  it("keeps a multi-tab voter's open ballot until their last tab leaves", () => {
    const s = server(0);
    const ada = s.join("Ada");
    const tab1 = s.join("Cy", "Cy", "cy-1");
    const tab2 = s.join("Cy", "Cy", "cy-2");
    ok(s.write(ada, (doc) => votes(doc).push([newVote("Ada", "Ada", { id: "v1" })])));
    ok(s.write(tab1, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), ballot("a", "Cy"))));

    s.deliver(s.rooms.leave(tab1, true));
    expect(find(s.doc(ada), "v1").get(BALLOT_PREFIX + key("Cy"))).toEqual(ballot("a", "Cy"));

    s.deliver(s.rooms.leave(tab2, true));
    expect(find(s.doc(ada), "v1").get(BALLOT_PREFIX + key("Cy"))).toBeUndefined();
  });

  it.each(["dropped", "half-open"] as const)("withdraws the old voter key's open ballot when resuming with a new voter key (%s)", (mode) => {
    const s = server(0);
    const ada = s.join("Ada");
    const cy = s.join("Cy", "CyOld", "cy-1");
    ok(s.write(ada, (doc) => votes(doc).push([
      newVote("Ada", "Ada", { id: "open" }),
      newVote("Ada", "Ada", { id: "closed" }),
    ])));
    ok(s.write(cy, (doc) => {
      find(doc, "open").set(BALLOT_PREFIX + key("CyOld"), ballot("a", "Cy"));
      find(doc, "closed").set(BALLOT_PREFIX + key("CyOld"), ballot("b", "Cy"));
    }));
    ok(s.write(ada, (doc) => {
      find(doc, "closed").set("closed", true);
      find(doc, "closed").set("closedBy", "Ada");
    }));

    const resumeToken = s.resumeOf(cy);
    if (mode === "dropped") s.deliver(s.rooms.leave(cy, false));
    // Rejoin with the same resume token (e.g. localStorage cleared so browser generated a fresh voter secret).
    const cy2 = s.join("Cy", "CyNew", "cy-2", resumeToken, true);
    for (const conn of [ada, cy2]) {
      expect(find(s.doc(conn), "open").get(BALLOT_PREFIX + key("CyOld"))).toBeUndefined();
      expect(find(s.doc(conn), "closed").get(BALLOT_PREFIX + key("CyOld"))).toEqual(ballot("b", "Cy"));
    }
    const fresh = s.join("Fresh");
    expect(find(s.doc(fresh), "open").get(BALLOT_PREFIX + key("CyOld"))).toBeUndefined();
  });

  it("keeps the old voter key's open ballot on key-changed resume when another tab still holds that key", () => {
    const s = server(0);
    const ada = s.join("Ada");
    const tab1 = s.join("Cy", "CyOld", "cy-1");
    const tab2 = s.join("Cy", "CyOld", "cy-2");
    ok(s.write(ada, (doc) => votes(doc).push([newVote("Ada", "Ada", { id: "v1" })])));
    ok(s.write(tab1, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("CyOld"), ballot("a", "Cy"))));

    const resumeToken = s.resumeOf(tab1);
    s.deliver(s.rooms.leave(tab1, false));
    s.join("Cy", "CyNew", "cy-3", resumeToken, true);
    expect(find(s.doc(ada), "v1").get(BALLOT_PREFIX + key("CyOld"))).toEqual(ballot("a", "Cy"));

    s.deliver(s.rooms.leave(tab2, true));
    expect(find(s.doc(ada), "v1").get(BALLOT_PREFIX + key("CyOld"))).toBeUndefined();
  });
});

describe("compaction", () => {
  it("keeps votes, their order and ballots, and votes still work afterwards", () => {
    const { s, ada, ben, cy } = started();
    ok(s.write(ada, (doc) => votes(doc).push([newVote("Ada", "Ada", { id: "v2", question: "Which game next?" })])));
    ok(s.write(cy, (doc) => find(doc, "v1").set(BALLOT_PREFIX + key("Cy"), ballot("b", "Cy", "cyVerCompact1"))));
    ok(s.write(ben, (doc) => { find(doc, "v1").set("closed", true); find(doc, "v1").set("closedBy", "Ben"); }));
    // An ordering key this long makes the server compact the board.
    const row = voteMap({ id: "row", text: "Bring snacks", done: false, doneBy: null, by: "Ada", pos: "V".repeat(BOARD_COMPACT_POSITION) });
    const generation = () => (s.rooms as unknown as { rooms: Map<string, { board: { generation: number } }> }).rooms.get(ROOM)!.board.generation;
    ok(s.write(ada, (doc) => doc.getArray("items").push([row])));
    expect(generation()).toBe(1);
    const doc = s.doc(cy);
    expect(votes(doc).toArray().map((v) => v.get("id"))).toEqual(["v1", "v2"]);
    expect(find(doc, "v1").toJSON()).toMatchObject({ closed: true, closedBy: "Ben", [BALLOT_PREFIX + key("Cy")]: ballot("b", "Cy", "cyVerCompact1") });
    // The rules still hold on the compacted board.
    refused(s.write(cy, (d) => find(d, "v1").set(BALLOT_PREFIX + key("Cy"), ballot("a", "Cy"))), "That vote has closed.");
    ok(s.write(cy, (d) => find(d, "v2").set(BALLOT_PREFIX + key("Cy"), ballot("a", "Cy"))));
    refused(s.write(ben, (d) => find(d, "v2").set(BALLOT_PREFIX + key("Cy"), ballot("b", "Cy"))));
    expect(toBase64(Y.encodeStateAsUpdate(doc)).length).toBeGreaterThan(0);
  });
});
