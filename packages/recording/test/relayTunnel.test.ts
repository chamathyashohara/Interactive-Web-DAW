import { createHash } from "node:crypto";
import dgram from "node:dgram";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { RelayServer, startRelayServer } from "../src/node/relayServer";
import { RelayTunnel, relayUrl, type TunnelEvent } from "../src/node/relayTunnel";

// One PC stands in for two: the Producer's DAW and tunnel use 127.0.0.1, the Singer's DAW and tunnel use 127.0.0.2.
const P_ADDR = "127.0.0.1";
const S_ADDR = "127.0.0.2";
// Windows and Linux answer on all of 127.0.0.0/8; macOS has only 127.0.0.1 unless an alias is added
// (sudo ifconfig lo0 alias 127.0.0.2 up). Without it these tests cannot run, so they are skipped with this reason instead of failing.
const secondLoopback = await new Promise<boolean>((resolve) => {
  const probe = net.createServer();
  probe.once("error", () => resolve(false));
  probe.listen(0, S_ADDR, () => probe.close(() => resolve(true)));
});
const needs2 = secondLoopback ? describe : describe.skip;
if (!secondLoopback) console.warn(`relayTunnel tests skipped: ${S_ADDR} is not a loopback address on this machine (macOS: sudo ifconfig lo0 alias ${S_ADDR} up)`);
const CODE = "482913";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function until(cond: () => boolean, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

let nextBase = 30000 + Math.floor(Math.random() * 20000);
const newBase = () => (nextBase += 10);

/** A fake Producer DAW: echoes every byte back on the control (base) and take-copy (base+2) ports, and records who connected. */
async function fakeProducerDaw(base: number) {
  const peers: string[] = [];
  const closed: number[] = [];
  for (const port of [base, base + 2]) {
    const srv = net.createServer((s) => {
      peers.push(s.remoteAddress ?? "");
      s.on("data", (d) => s.write(d));
      s.on("close", () => closed.push(port));
      s.on("error", () => {});
    });
    await new Promise<void>((r) => srv.listen(port, P_ADDR, () => r()));
    cleanup.push(() => new Promise<void>((r) => srv.close(() => r())));
  }
  return { peers, closed };
}

async function setup() {
  const relay: RelayServer = await startRelayServer({ port: 0, udpPort: 0, host: "127.0.0.1" });
  cleanup.push(() => relay.close());
  const base = newBase();
  const producer = new RelayTunnel({ relay: `127.0.0.1:${relay.port}`, pairingCode: CODE, role: "producer", basePort: base, localAddress: P_ADDR, keepAliveMs: 200 });
  expect(await producer.start()).toBe("");
  cleanup.push(() => producer.stop());
  const singer = new RelayTunnel({ relay: `127.0.0.1:${relay.port}`, pairingCode: CODE, role: "singer", basePort: base, localAddress: S_ADDR, keepAliveMs: 200 });
  expect(await singer.start()).toBe("");
  cleanup.push(() => singer.stop());
  await until(() => producer.peerPresent, "producer sees the singer");
  return { relay, base, producer, singer };
}

/** The Singer's DAW opening a TCP connection to "the producer" (really its own tunnel). */
async function singerConnects(port: number) {
  const s = net.connect(port, S_ADDR);
  cleanup.push(() => s.destroy());
  const got: Buffer[] = [];
  let ended = false;
  s.on("data", (d: Buffer) => got.push(d));
  s.on("close", () => (ended = true));
  s.on("error", () => {});
  await new Promise<void>((r) => s.once("connect", () => r()));
  return { s, got, bytes: () => Buffer.concat(got), get ended() { return ended; } };
}

describe("relayUrl", () => {
  it("accepts host, host:port and ws/wss links, with 52100 as the default port", () => {
    expect(relayUrl("relay.example.org")).toBe("ws://relay.example.org:52100");
    expect(relayUrl("203.0.113.7:6000")).toBe("ws://203.0.113.7:6000");
    expect(relayUrl("wss://relay.example.org")).toBe("wss://relay.example.org");
    expect(relayUrl("")).toBe("");
    expect(relayUrl("http://x")).toBe("");
  });
});

needs2("relay tunnel: TCP channels (steps 3a/3b)", () => {
  it("the Singer's DAW reaches the Producer's DAW through both tunnels and the relay", async () => {
    const { base } = await setup();
    const daw = await fakeProducerDaw(base);
    const c = await singerConnects(base);
    c.s.write("HELLO from the singer");
    await until(() => c.bytes().toString() === "HELLO from the singer", "echo");
    expect(daw.peers).toEqual([P_ADDR]); // the Producer's DAW sees a local connection, as with "This PC only"
  });

  it("carries 2 MB (a take copy) intact, in order, through the 16 KiB frames", async () => {
    const { base } = await setup();
    await fakeProducerDaw(base);
    const c = await singerConnects(base + 2);
    const data = Buffer.alloc(2 * 1024 * 1024);
    for (let i = 0; i < data.length; i++) data[i] = (i * 7 + (i >> 11)) & 0xff;
    c.s.write(data);
    await until(() => c.bytes().length === data.length, "2 MB echoed", 20000);
    const h = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    expect(h(c.bytes())).toBe(h(data));
  });

  it("several connections at once stay separate, and closing one side closes the other", async () => {
    const { base, producer } = await setup();
    const daw = await fakeProducerDaw(base);
    const a = await singerConnects(base);
    const b = await singerConnects(base + 2);
    a.s.write("aaa");
    b.s.write("bbb");
    await until(() => a.bytes().toString() === "aaa" && b.bytes().toString() === "bbb", "separate echoes");

    a.s.end(); // the Singer's DAW closes the control connection
    await until(() => daw.closed.includes(base), "producer DAW sees the close");
    expect(b.ended).toBe(false);
    await until(() => producer.stats().connectionsClosed >= 1, "counted");
  });

  it("measures the round trip to the relay for the bulk pacer, and a paced take copy drains its queue", async () => {
    const { base, singer } = await setup();
    await fakeProducerDaw(base);
    await until(() => singer.stats().relayRttMs > 0, "first relay round trip", 3000);
    const c = await singerConnects(base + 2);
    const data = Buffer.alloc(1024 * 1024, 7);
    c.s.write(data);
    await until(() => c.bytes().length === data.length, "1 MB echoed through the paced channel", 20000);
    const s = singer.stats();
    expect(s.bulkQueuedBytes).toBe(0);
    expect(s.relayBaseRttMs).toBeGreaterThanOrEqual(0);
    expect(s.bulkRateCuts).toBe(0); // loopback: no queue, so no cuts
  });

  it("control data is not held up behind a take copy (bulk waits in its own queue)", async () => {
    const { base, singer } = await setup();
    await fakeProducerDaw(base);
    const copy = await singerConnects(base + 2);
    const control = await singerConnects(base);
    copy.s.write(Buffer.alloc(4 * 1024 * 1024, 1)); // 4 MB queued for the copy channel
    const t0 = Date.now();
    control.s.write("PING");
    await until(() => control.bytes().toString() === "PING", "control echo while the copy is queued", 5000);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(singer.stats().bulkQueuedBytes).toBeGreaterThan(0); // the copy really was still waiting
  });

  it("an abandoned take copy is closed at once: its queued data is dropped, so the producer is free for the resume", async () => {
    const { base, singer } = await setup();
    const daw = await fakeProducerDaw(base);
    const copy = await singerConnects(base + 2);
    copy.s.write(Buffer.alloc(4 * 1024 * 1024, 3)); // far more than the pacer lets out at once
    await until(() => singer.stats().bulkQueuedBytes > 0, "copy data queued");
    copy.s.destroy(); // the Singer's DAW gives up on this connection (it will resume on a new one)
    await until(() => daw.closed.includes(base + 2), "producer DAW sees the close promptly", 3000);
    expect(singer.stats().bulkDroppedBytes).toBeGreaterThan(0);
    expect(singer.stats().bulkQueuedBytes).toBe(0);
  });

  it("a wrong pairing code is refused by the relay, in words", async () => {
    const relay = await startRelayServer({ port: 0, udpPort: 0, host: "127.0.0.1" });
    cleanup.push(() => relay.close());
    const singer = new RelayTunnel({ relay: `127.0.0.1:${relay.port}`, pairingCode: "111111", role: "singer", basePort: newBase(), localAddress: S_ADDR });
    const err = await singer.start();
    expect(err).toMatch(/no session/);
  });

  it("an unreachable relay gives an error, not a hang", async () => {
    const singer = new RelayTunnel({ relay: "127.0.0.1:1", pairingCode: CODE, role: "singer", basePort: newBase(), localAddress: S_ADDR, connectTimeoutMs: 2000 });
    expect(await singer.start()).toMatch(/cannot reach the relay/);
  });

  it("when the Producer stops, the Singer's tunnel is told and closes", async () => {
    const { producer, singer } = await setup();
    const events: TunnelEvent[] = [];
    singer.onEvent = (e) => events.push(e);
    await producer.stop();
    await until(() => events.some((e) => e.kind === "closed"), "singer closed");
    expect(singer.lastError).toMatch(/Producer left/);
  });
});

needs2("relay tunnel: talkback over real UDP (step 3c)", () => {
  it("talkback goes both ways and each DAW sees it from the address it expects", async () => {
    const { base, producer, singer } = await setup();
    // The Producer's DAW: its media socket on base+1, learning the performer from the first datagram (as MediaEndpoint does).
    const pDaw = dgram.createSocket("udp4");
    cleanup.push(() => pDaw.close());
    const pGot: Array<{ d: Buffer; from: dgram.RemoteInfo }> = [];
    pDaw.on("message", (d, from) => pGot.push({ d, from }));
    await new Promise<void>((r) => pDaw.bind(base + 1, P_ADDR, () => r()));
    // The Singer's DAW: a socket "connected" to the producer's media port (really its own tunnel on 127.0.0.2).
    const sDaw = dgram.createSocket("udp4");
    cleanup.push(() => sDaw.close());
    const sGot: Array<{ d: Buffer; from: dgram.RemoteInfo }> = [];
    sDaw.on("message", (d, from) => sGot.push({ d, from }));
    await new Promise<void>((r) => sDaw.bind(0, S_ADDR, () => r()));
    await new Promise<void>((r) => sDaw.connect(base + 1, S_ADDR, () => r()));

    await sleep(300); // both keep-alives reached the relay
    sDaw.send(Buffer.from("singer talkback 1"));
    await until(() => pGot.length === 1, "producer DAW got talkback");
    expect(pGot[0]!.d.toString()).toBe("singer talkback 1");
    expect(pGot[0]!.from.address).toBe(P_ADDR); // looks like a local performer

    pDaw.send(Buffer.from("producer talkback 1"), pGot[0]!.from.port, pGot[0]!.from.address); // reply where it came from
    await until(() => sGot.length === 1, "singer DAW got talkback");
    expect(sGot[0]!.d.toString()).toBe("producer talkback 1");
    expect(sGot[0]!.from.address).toBe(S_ADDR); // from "the producer's" media port, as the Singer's DAW checks
    expect(sGot[0]!.from.port).toBe(base + 1);

    expect(singer.stats().talkbackToRelay).toBe(1);
    expect(producer.stats().talkbackFromRelay).toBe(1);
  });

  it("ignores talkback that does not come from the relay", async () => {
    const { singer } = await setup();
    const stranger = dgram.createSocket("udp4");
    cleanup.push(() => stranger.close());
    await new Promise<void>((r) => stranger.bind(0, P_ADDR, () => r()));
    // A stranger who found the tunnel's relay-facing (OUTWARD) port sends fake talkback: it must not reach the DAW.
    const outwardPort = (singer as unknown as { outward: dgram.Socket }).outward.address().port;
    stranger.send(Buffer.from("fake talkback"), outwardPort, "127.0.0.1");
    await until(() => singer.stats().talkbackDropped === 1, "dropped");
    expect(singer.stats().talkbackFromRelay).toBe(0);
  });

  it("on one PC, accepts its own DAW's talkback even though Windows sends it from 127.0.0.1 to the tunnel on 127.0.0.2", async () => {
    const { singer, base } = await setup();
    const daw = dgram.createSocket("udp4");
    cleanup.push(() => daw.close());
    // Like the Singer's MediaEndpoint: an unbound socket connected to the tunnel's local talkback port.
    await new Promise<void>((r) => daw.connect(base + 1, S_ADDR, () => r()));
    daw.send(Buffer.from([1, 2, 3]));
    await until(() => singer.stats().talkbackToRelay === 1, "forwarded to the relay");
    expect(singer.stats().talkbackDropped).toBe(0);
  });
});
