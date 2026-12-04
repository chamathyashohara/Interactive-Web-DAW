import dgram from "node:dgram";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { tunnel } from "../src";
import { RelayServer, relayRoomKey, startRelayServer } from "../src/node/relayServer";
import { addTicket, makeUdpTicket } from "../src/node/relayUdp";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const servers: RelayServer[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  sockets.splice(0).forEach((s) => s.terminate());
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function relay(opts: Partial<Parameters<typeof startRelayServer>[0]> = {}) {
  const s = await startRelayServer({ port: 0, udpPort: 0, host: "127.0.0.1", ...opts });
  servers.push(s);
  return s;
}

/** A test PC: connects, records every text message it receives and every binary frame. */
async function pc(server: RelayServer) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
  sockets.push(ws);
  const texts: Array<Record<string, unknown>> = [];
  const frames: Buffer[] = [];
  let closed = false;
  ws.on("message", (d, isBinary) => (isBinary ? frames.push(d as Buffer) : texts.push(JSON.parse(d.toString()))));
  ws.on("close", () => (closed = true));
  await new Promise((r, j) => ws.once("open", r).once("error", j));
  return {
    ws, texts, frames,
    get closed() { return closed; },
    say: (m: object) => ws.send(JSON.stringify(m)),
    last: () => texts[texts.length - 1],
  };
}

async function until(cond: () => boolean, what: string, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const ROOM = relayRoomKey("483920");

describe("relay server: rooms", () => {
  it("the room key is a SHA-256 of the code, never the code itself", () => {
    expect(ROOM).toMatch(/^[0-9a-f]{64}$/);
    expect(ROOM).not.toContain("483920");
    expect(relayRoomKey("483920")).toBe(ROOM); // both PCs compute the same key
    expect(relayRoomKey("483921")).not.toBe(ROOM);
  });

  it("Producer creates, Singer joins, and tunnel frames pass both ways unchanged", async () => {
    const s = await relay();
    const producer = await pc(s);
    producer.say({ t: "create", room: ROOM });
    await until(() => producer.texts.length === 1, "producer ready");
    expect(producer.last()).toMatchObject({ t: "ready", role: "producer", peer: false });

    const singer = await pc(s);
    singer.say({ t: "join", room: ROOM });
    await until(() => singer.texts.length === 1 && producer.texts.length === 2, "join");
    expect(singer.last()).toMatchObject({ t: "ready", role: "singer", peer: true });
    expect(producer.last()).toEqual({ t: "peer", present: true });

    const up = tunnel.encodeTunnelFrame({ type: tunnel.TunnelType.Data, stream: 1, channel: tunnel.TunnelChannel.Control, payload: new Uint8Array([1, 2, 3]) });
    const down = tunnel.encodeTunnelFrame({ type: tunnel.TunnelType.Data, stream: 1, channel: tunnel.TunnelChannel.Control, payload: new Uint8Array([4, 5]) });
    singer.ws.send(up);
    producer.ws.send(down);
    await until(() => producer.frames.length === 1 && singer.frames.length === 1, "frames");
    expect([...producer.frames[0]!]).toEqual([...up]);
    expect([...singer.frames[0]!]).toEqual([...down]);
    expect(s.stats()).toMatchObject({ rooms: 1, framesForwarded: 2 });
  });

  it("refuses a wrong code, a second Singer, a duplicate room and a malformed hello", async () => {
    const s = await relay();
    const producer = await pc(s);
    producer.say({ t: "create", room: ROOM });
    await until(() => producer.texts.length === 1, "ready");

    const wrong = await pc(s);
    wrong.say({ t: "join", room: relayRoomKey("000000") });
    await until(() => wrong.closed, "wrong code closed");
    expect(wrong.last()).toMatchObject({ t: "error", code: "no-room" });

    const singer = await pc(s);
    singer.say({ t: "join", room: ROOM });
    await until(() => singer.texts.length === 1, "singer ready");
    const second = await pc(s);
    second.say({ t: "join", room: ROOM });
    await until(() => second.closed, "second singer closed");
    expect(second.last()).toMatchObject({ t: "error", code: "room-full" });

    const dup = await pc(s);
    dup.say({ t: "create", room: ROOM });
    await until(() => dup.closed, "duplicate closed");
    expect(dup.last()).toMatchObject({ t: "error", code: "room-taken" });

    const junk = await pc(s);
    junk.say({ t: "join", room: "483920" }); // the plain code instead of its hash
    await until(() => junk.closed, "junk closed");
    expect(junk.last()).toMatchObject({ t: "error", code: "bad-message" });
  });

  it("a Singer can leave and rejoin; the Producer leaving closes the room", async () => {
    const s = await relay();
    const producer = await pc(s);
    producer.say({ t: "create", room: ROOM });
    const singer = await pc(s);
    await until(() => producer.texts.length === 1, "ready");
    singer.say({ t: "join", room: ROOM });
    await until(() => producer.texts.length === 2, "peer present");

    singer.ws.close();
    await until(() => producer.texts.length === 3, "peer gone");
    expect(producer.last()).toEqual({ t: "peer", present: false });

    const again = await pc(s); // reconnect after a Wi-Fi drop
    again.say({ t: "join", room: ROOM });
    await until(() => again.texts.length === 1, "rejoined");
    expect(again.last()).toMatchObject({ t: "ready", role: "singer" });

    producer.ws.close();
    await until(() => again.closed, "singer told");
    expect(again.last()).toMatchObject({ t: "error", code: "producer-left" });
    await until(() => s.stats().rooms === 0, "room removed");
  });

  it("limits wrong codes per address (a 6-digit code must not be guessable)", async () => {
    const s = await relay({ maxWrongJoinsPerMinute: 3 });
    const producer = await pc(s);
    producer.say({ t: "create", room: ROOM });
    await until(() => producer.texts.length === 1, "ready");
    for (let i = 0; i < 3; i++) {
      const g = await pc(s);
      g.say({ t: "join", room: relayRoomKey(String(100000 + i)) });
      await until(() => g.closed, "guess refused");
    }
    const right = await pc(s); // even the right code is refused now
    right.say({ t: "join", room: ROOM });
    await until(() => right.closed, "locked out");
    expect(right.last()).toMatchObject({ t: "error", code: "too-many-attempts" });
  });

  it("closes a silent connection and expires a room nobody joins", async () => {
    const s = await relay({ helloTimeoutMs: 100, roomIdleMs: 200 });
    const silent = await pc(s);
    await until(() => silent.closed, "silent closed");
    expect(silent.last()).toMatchObject({ t: "error", code: "timeout" });

    const producer = await pc(s);
    producer.say({ t: "create", room: ROOM });
    await until(() => producer.closed, "room expired", 3000);
    expect(producer.last()).toMatchObject({ t: "error", code: "expired" });
  });

  it("drops frames when the other PC is absent, and refuses frames before a room", async () => {
    const s = await relay();
    const producer = await pc(s);
    producer.say({ t: "create", room: ROOM });
    await until(() => producer.texts.length === 1, "ready");
    producer.ws.send(new Uint8Array([2, 0, 0, 0, 1, 0, 9]));
    await until(() => s.stats().framesDropped === 1, "dropped");

    const early = await pc(s);
    early.ws.send(new Uint8Array([2, 0, 0, 0, 1, 0, 9]));
    await until(() => early.closed, "early closed");
    expect(early.last()).toMatchObject({ t: "error", code: "not-in-room" });
  });
});

describe("relay server: UDP tickets (step 2b-2)", () => {
  it("each PC gets its own UDP ticket in the ready message", async () => {
    const s = await relay();
    const producer = await pc(s);
    producer.say({ t: "create", room: ROOM });
    await until(() => producer.texts.length === 1, "producer ready");
    const singer = await pc(s);
    singer.say({ t: "join", room: ROOM });
    await until(() => singer.texts.length === 1, "singer ready");

    const pTicket = producer.texts[0]!.udpTicket;
    const sTicket = singer.texts[0]!.udpTicket;
    expect(pTicket).toMatch(/^[0-9a-f]{16}$/); // 8 bytes as hex (ticketKey)
    expect(sTicket).toMatch(/^[0-9a-f]{16}$/);
    expect(pTicket).not.toBe(sTicket);
    expect(s.stats().tickets).toBe(2);
  });

  it("a PC's ticket is forgotten when it leaves, and a rejoining Singer gets a new one", async () => {
    const s = await relay();
    const producer = await pc(s);
    producer.say({ t: "create", room: ROOM });
    await until(() => producer.texts.length === 1, "producer ready");
    const singer = await pc(s);
    singer.say({ t: "join", room: ROOM });
    await until(() => singer.texts.length === 1, "singer ready");
    const oldTicket = singer.texts[0]!.udpTicket;

    singer.ws.close();
    await until(() => s.stats().tickets === 1, "singer ticket forgotten");

    const again = await pc(s);
    again.say({ t: "join", room: ROOM });
    await until(() => again.texts.length === 1, "rejoined");
    expect(again.texts[0]!.udpTicket).toMatch(/^[0-9a-f]{16}$/);
    expect(again.texts[0]!.udpTicket).not.toBe(oldTicket);
    expect(s.stats().tickets).toBe(2);

    producer.ws.close();
    await until(() => s.stats().tickets === 0, "all tickets forgotten");
  });

  it("a refused join gets no ticket", async () => {
    const s = await relay();
    const wrong = await pc(s);
    wrong.say({ t: "join", room: ROOM }); // no such room
    await until(() => wrong.closed, "refused");
    expect(wrong.last()).not.toHaveProperty("udpTicket");
    expect(s.stats().tickets).toBe(0);
  });
});

describe("relay server: talkback over UDP (step 2b-3)", () => {
  const udpSockets: dgram.Socket[] = [];
  afterEach(() => udpSockets.splice(0).forEach((u) => u.close()));

  /** A PC's UDP socket: records what it receives (payload + where from). */
  async function udpPc() {
    const u = dgram.createSocket("udp4");
    udpSockets.push(u);
    const got: Array<{ data: Buffer; port: number }> = [];
    u.on("message", (data, r) => got.push({ data, port: r.port }));
    await new Promise<void>((r) => u.bind(0, "127.0.0.1", () => r()));
    return { u, got, send: (s: RelayServer, b: Uint8Array) => u.send(b, s.udpPort, "127.0.0.1") };
  }

  /** A room with both PCs joined; returns their tickets as bytes. */
  async function room(s: RelayServer) {
    const producer = await pc(s);
    producer.say({ t: "create", room: ROOM });
    await until(() => producer.texts.length === 1, "producer ready");
    const singer = await pc(s);
    singer.say({ t: "join", room: ROOM });
    await until(() => singer.texts.length === 1, "singer ready");
    const tP = Buffer.from(producer.texts[0]!.udpTicket as string, "hex");
    const tS = Buffer.from(singer.texts[0]!.udpTicket as string, "hex");
    return { producer, singer, tP, tS };
  }

  it("the ready message says which UDP port to use; by default the same number as the TCP port", async () => {
    const s = await relay({ udpPort: undefined });
    expect(s.udpPort).toBe(s.port);
    const p = await pc(s);
    p.say({ t: "create", room: ROOM });
    await until(() => p.texts.length === 1, "ready");
    expect(p.last()).toMatchObject({ udpPort: s.port });
  });

  it("talkback passes both ways, unchanged and without the ticket, once each PC has sent once", async () => {
    const s = await relay();
    const { tP, tS } = await room(s);
    const P = await udpPc();
    const S = await udpPc();
    P.send(s, tP); // keep-alives: the relay learns both addresses
    S.send(s, tS);
    await until(() => s.stats().udpKeepAlives === 2, "keep-alives");

    const fromSinger = Buffer.from([26, 1, 2, 3, 4, 5]); // stands in for a media packet
    const fromProducer = Buffer.from([26, 9, 8, 7]);
    S.send(s, addTicket(tS, fromSinger));
    P.send(s, addTicket(tP, fromProducer));
    await until(() => P.got.length === 1 && S.got.length === 1, "talkback both ways");
    expect(P.got[0]!.data.equals(fromSinger)).toBe(true);
    expect(S.got[0]!.data.equals(fromProducer)).toBe(true);
    expect(P.got[0]!.port).toBe(s.udpPort); // it comes from the relay, not from the other PC
    expect(s.stats().udpForwarded).toBe(2);
  });

  it("drops talkback with a wrong ticket, a malformed datagram, or before the other PC's address is known", async () => {
    const s = await relay();
    const { tP, tS } = await room(s);
    const P = await udpPc();
    const S = await udpPc();
    P.send(s, tP);
    await until(() => s.stats().udpKeepAlives === 1, "producer known");

    S.send(s, addTicket(makeUdpTicket(), Buffer.from([1, 2, 3]))); // a ticket the relay never gave
    S.send(s, Buffer.from([1, 2, 3])); // too short to hold a ticket
    P.send(s, addTicket(tP, Buffer.from([7]))); // the Singer has not sent yet: nowhere to forward
    await until(() => s.stats().udpDropped === 3, "three drops");
    expect(P.got.length + S.got.length).toBe(0);

    S.send(s, addTicket(tS, Buffer.from([5]))); // a valid one still works
    await until(() => P.got.length === 1, "valid packet");
  });

  it("an old ticket stops working when its PC leaves", async () => {
    const s = await relay();
    const { singer, tP, tS } = await room(s);
    const P = await udpPc();
    const S = await udpPc();
    P.send(s, tP);
    S.send(s, tS);
    await until(() => s.stats().udpKeepAlives === 2, "both known");

    singer.ws.close();
    await until(() => s.stats().tickets === 1, "singer gone");
    S.send(s, addTicket(tS, Buffer.from([1]))); // old Singer ticket
    P.send(s, addTicket(tP, Buffer.from([2]))); // the Singer's old address is forgotten too
    await until(() => s.stats().udpDropped === 2, "both dropped");
    expect(P.got.length + S.got.length).toBe(0);
  });

  it("follows a PC whose router changes its port (NAT rebinding)", async () => {
    const s = await relay();
    const { tP, tS } = await room(s);
    const P = await udpPc();
    const S1 = await udpPc();
    P.send(s, tP);
    S1.send(s, tS);
    await until(() => s.stats().udpKeepAlives === 2, "both known");

    const S2 = await udpPc(); // same Singer, new public port
    S2.send(s, tS);
    await until(() => s.stats().udpKeepAlives === 3, "new address learned");
    P.send(s, addTicket(tP, Buffer.from([42])));
    await until(() => S2.got.length === 1, "delivered to the new port");
    expect(S1.got.length).toBe(0);
  });
});
