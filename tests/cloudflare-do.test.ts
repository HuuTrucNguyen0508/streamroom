import { mkdirSync } from "node:fs";
import * as Y from "yjs";
import WebSocket from "ws";
import { unstable_startWorker } from "wrangler";
import { describe, expect, it } from "vitest";
import { BOARD_PROTOCOL_VERSION, fromBase64, toBase64 } from "../src/shared/board.ts";
import { randomId, type MemberState, type RoomId, type ServerMessage } from "../src/shared/protocol.ts";
import { voterKey } from "../src/shared/votes.ts";

const state: MemberState = { muted: false, hasMic: true, share: null };

interface Client {
  ws: WebSocket;
  next: () => Promise<ServerMessage>;
  close: () => Promise<void>;
}

async function connect(wsUrl: string): Promise<Client> {
  const ws = new WebSocket(wsUrl);
  const queue: ServerMessage[] = [];
  const waiters: ((msg: ServerMessage) => void)[] = [];
  ws.on("message", (data) => {
    const msg = JSON.parse(String(data)) as ServerMessage;
    const waiter = waiters.shift();
    if (waiter) waiter(msg);
    else queue.push(msg);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  return {
    ws,
    next: () => new Promise<ServerMessage>((resolve, reject) => {
      if (queue.length > 0) return resolve(queue.shift()!);
      const timer = setTimeout(() => reject(new Error("timed out waiting for DO message")), 5_000);
      waiters.push((msg) => { clearTimeout(timer); resolve(msg); });
    }),
    close: () => new Promise<void>((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) return resolve();
      ws.once("close", () => resolve());
      ws.close();
    }),
  };
}

async function nextOf<T extends ServerMessage["t"]>(client: Client, type: T): Promise<Extract<ServerMessage, { t: T }>> {
  for (let i = 0; i < 10; i++) {
    const msg = await client.next();
    if (msg.t === type) return msg as Extract<ServerMessage, { t: T }>;
  }
  throw new Error(`did not receive ${type}`);
}

function startWorker() {
  // wrangler.jsonc serves ./dist/web as assets and refuses to start without it; tests run before the build in CI.
  mkdirSync("dist/web", { recursive: true });
  return unstable_startWorker({
    entrypoint: "src/cloudflare/worker.ts",
    compatibilityDate: "2026-11-07",
    bindings: {
      ROOMS: { type: "durable_object_namespace", class_name: "Room" },
      PERMANENT_ROOMS: { type: "durable_object_namespace", class_name: "PermanentRooms" },
    },
    dev: {
      server: { hostname: "127.0.0.1", port: 0 },
      inspector: false,
      liveReload: false,
      persist: false,
      logLevel: "error",
    },
  });
}

describe("Cloudflare Durable Object board WebSocket", () => {
  it("delivers a board update, returns its receipt, and restores snapshot + receipt on reconnect", async () => {
    const worker = await startWorker();
    const openClients: Client[] = [];
    try {
      await worker.ready;
      const base = (await worker.url).href.replace(/\/$/, "");
      const created = await fetch(`${base}/api/rooms`, {
        method: "POST",
        headers: { Origin: base, "Content-Type": "application/json" },
        body: JSON.stringify({ seats: 4 }),
      });
      expect(created.ok).toBe(true);
      const { id: room } = (await created.json()) as { id: RoomId };
      const wsUrl = `${base.replace(/^http/, "ws")}/ws?room=${room}`;

      const adaWriter = randomId(16);
      const adaSecret = randomId(16);
      const ada = await connect(wsUrl);
      openClients.push(ada);
      ada.ws.send(JSON.stringify({
        t: "join", room, name: "Ada", resume: null, state, boardWriter: adaWriter, voter: adaSecret, boardVersion: BOARD_PROTOCOL_VERSION,
      }));
      const adaJoined = await nextOf(ada, "joined");
      expect(adaJoined.boardGeneration).toBe(0);
      expect(adaJoined.boardSettled).toBeNull();
      expect(adaJoined.boardSplitStaging).toBe(true);

      const ben = await connect(wsUrl);
      openClients.push(ben);
      ben.ws.send(JSON.stringify({ t: "join", room, name: "Ben", resume: null, state }));
      const benJoined = await nextOf(ben, "joined");
      expect(benJoined.boardEpoch).toBe(adaJoined.boardEpoch);

      // Ada sends a real Yjs update with notes and a vote.
      const doc = new Y.Doc();
      Y.applyUpdate(doc, fromBase64(adaJoined.board)!);
      let updateBytes: Uint8Array | undefined;
      doc.on("update", (u: Uint8Array) => { updateBytes = u; });
      doc.transact(() => {
        doc.getText("notes").insert(0, "hello from DO");
        const poll = new Y.Map<unknown>();
        for (const [k, v] of Object.entries({
          id: "do-vote-1",
          question: "Pizza or tacos?",
          options: [{ id: "a", text: "Pizza" }, { id: "b", text: "Tacos" }],
          creator: voterKey(room, adaSecret),
          by: "Ada",
          closed: false,
          closedBy: null,
        })) poll.set(k, v);
        doc.getArray("votes").push([poll]);
      });
      doc.destroy();

      const update = toBase64(updateBytes!);
      ada.ws.send(JSON.stringify({ t: "board", seq: 1, generation: 0, update }));
      const [receipt, relayed] = await Promise.all([nextOf(ada, "board-reply"), nextOf(ben, "board")]);
      expect(receipt).toEqual({ t: "board-reply", seq: 1, code: "ok" });
      expect(relayed).toEqual({ t: "board", update });

      // Ada disconnects and reconnects with the same writer ID and resume token: receives the snapshot and receipt.
      await ada.close();
      const adaBack = await connect(wsUrl);
      openClients.push(adaBack);
      adaBack.ws.send(JSON.stringify({
        t: "join", room, name: "Ada", resume: adaJoined.resume, keep: true, state, boardWriter: adaWriter, voter: adaSecret, boardVersion: BOARD_PROTOCOL_VERSION,
      }));
      const reJoined = await nextOf(adaBack, "joined");
      expect(reJoined.boardEpoch).toBe(adaJoined.boardEpoch);
      expect(reJoined.boardGeneration).toBe(0);
      expect(reJoined.boardSettled).toEqual({ seq: 1, generation: 0, code: "ok" });

      const restored = new Y.Doc();
      Y.applyUpdate(restored, fromBase64(reJoined.board)!);
      expect(restored.getText("notes").toString()).toBe("hello from DO");
      expect(restored.getArray<Y.Map<unknown>>("votes").toArray().map((m) => m.get("question"))).toEqual(["Pizza or tacos?"]);
      restored.destroy();
    } finally {
      for (const c of openClients) await c.close();
      await worker.dispose();
    }
  });
});

describe("Cloudflare Durable Object removal", () => {
  it("removes a friend on the host's word, closes their socket, and turns their token away", async () => {
    const worker = await startWorker();
    const openClients: Client[] = [];
    try {
      await worker.ready;
      const base = (await worker.url).href.replace(/\/$/, "");
      const created = await fetch(`${base}/api/rooms`, { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: "{}" });
      const { id: room } = (await created.json()) as { id: RoomId };
      const wsUrl = `${base.replace(/^http/, "ws")}/ws?room=${room}`;
      const enter = async (name: string, resume: string | null = null) => {
        const client = await connect(wsUrl);
        openClients.push(client);
        client.ws.send(JSON.stringify({ t: "join", room, name, resume, state, keep: resume !== null ? true : undefined }));
        return client;
      };
      const ada = await enter("Ada");
      await nextOf(ada, "joined");
      const ben = await enter("Ben");
      const benJoined = await nextOf(ben, "joined");
      await nextOf(ada, "member-joined");

      const benClosed = new Promise<number>((resolve) => ben.ws.once("close", (code) => resolve(code)));
      ada.ws.send(JSON.stringify({ t: "remove", id: benJoined.you }));
      expect(await nextOf(ben, "removed")).toEqual({ t: "removed" });
      expect(await benClosed).toBe(4000);
      expect(await nextOf(ada, "member-left")).toEqual({ t: "member-left", id: benJoined.you, gone: true });

      // An older client reconnects with its token; it hears "locked", which it already treats as the end.
      const back = await enter("Ben", benJoined.resume);
      expect(await back.next()).toEqual({ t: "removed" });
      expect(await back.next()).toEqual({ t: "error", code: "locked", message: "The host removed you from the room." });
    } finally {
      for (const c of openClients) await c.close();
      await worker.dispose();
    }
  }, 30_000);
});
