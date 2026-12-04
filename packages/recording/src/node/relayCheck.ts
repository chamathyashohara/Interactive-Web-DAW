/**
 * Checks a relay server from this PC before a real session (ADR-006, step 6):
 *
 *   npm run relay:check -w @daw/recording -- <server>          e.g.  203.0.113.7:52100
 *
 * It plays both PCs at once: opens a test room (random code) as "Producer" and joins it as "Singer", then
 *   1. TCP:  sends 10 tunnel frames Producer -> relay -> Singer -> relay -> Producer and times them (the control/copy/backing path);
 *   2. UDP:  sends 100 talkback-sized datagrams the same way through the relay's UDP port (the talkback path), and counts the losses.
 * It prints whether each path works, the round-trip times (min / median / max), the jitter and the loss, so the result can be filed as
 * evidence. No audio and no real pairing code is involved. Exit code 0 = both paths work, 1 = something is wrong (the reason is printed).
 *
 * Note: both test "PCs" are this PC, so each round trip crosses this PC's link to the relay four times - the same number of crossings as a
 * real Producer -> relay -> Singer -> relay -> Producer round trip. The figure is what two PCs with a connection like this one would see.
 */
import dgram from "node:dgram";
import { lookup } from "node:dns/promises";
import net from "node:net";
import { WebSocket, type RawData } from "ws";
import { TunnelChannel, TunnelType, decodeTunnelFrame, encodeTunnelFrame } from "../tunnelFrame";
import { relayRoomKey } from "./relayServer";
import { relayUrl } from "./relayTunnel";
import { addTicket } from "./relayUdp";

const TCP_PROBES = 10;
const UDP_PROBES = 100;
const UDP_SPACING_MS = 20; // like talkback: one packet every 10-20 ms
const UDP_PAYLOAD = 120; // about one 10 ms Opus talkback packet with its 26-byte header

interface Ready { ticket: Buffer; udpPort: number }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => Number(process.hrtime.bigint()) / 1e6; // ms

function stats(rtts: number[]): string {
  if (!rtts.length) return "no replies";
  const s = [...rtts].sort((a, b) => a - b);
  const med = s[Math.floor(s.length / 2)]!;
  let jitter = 0; // mean difference between consecutive round trips (RFC 3550 style, simplified)
  for (let i = 1; i < rtts.length; i++) jitter += Math.abs(rtts[i]! - rtts[i - 1]!);
  jitter = rtts.length > 1 ? jitter / (rtts.length - 1) : 0;
  return `round trip min ${s[0]!.toFixed(1)} ms, median ${med.toFixed(1)} ms, max ${s[s.length - 1]!.toFixed(1)} ms, jitter ${jitter.toFixed(1)} ms`;
}

/** Opens a WebSocket, sends create/join, and waits for the relay's ready message. */
function enter(url: string, t: "create" | "join", room: string, timeoutMs = 10000): Promise<{ ws: WebSocket; ready: Ready; ms: number }> {
  return new Promise((resolve, reject) => {
    const t0 = now();
    const ws = new WebSocket(url, { handshakeTimeout: timeoutMs });
    const timer = setTimeout(() => (ws.terminate(), reject(new Error(`no answer from the relay within ${timeoutMs / 1000} s`))), timeoutMs);
    ws.once("error", (e) => (clearTimeout(timer), reject(e)));
    ws.once("open", () => ws.send(JSON.stringify({ t, room })));
    ws.on("message", (d: RawData, isBinary: boolean) => {
      if (isBinary) return;
      const m = JSON.parse(d.toString()) as { t?: string; udpTicket?: string; udpPort?: number; text?: string };
      if (m.t === "error") return clearTimeout(timer), reject(new Error(`the relay refused: ${m.text}`));
      if (m.t === "ready" && typeof m.udpTicket === "string" && typeof m.udpPort === "number") {
        clearTimeout(timer);
        resolve({ ws, ready: { ticket: Buffer.from(m.udpTicket, "hex"), udpPort: m.udpPort }, ms: now() - t0 });
      }
    });
  });
}

async function main(): Promise<number> {
  const input = process.argv[2] ?? "";
  const url = relayUrl(input);
  if (!url) {
    console.error(`usage: npm run relay:check -w @daw/recording -- <server>     e.g. 203.0.113.7:52100   (got "${input}")`);
    return 1;
  }
  const host = new URL(url).hostname;
  console.log(`Checking the relay at ${url}`);

  // ---- 1. rooms over TCP (WebSocket) ----
  const room = relayRoomKey(`check-${Math.random().toString().slice(2, 10)}`);
  let a, b;
  try {
    a = await enter(url, "create", room);
    b = await enter(url, "join", room);
  } catch (e) {
    console.log(`FAIL  TCP: cannot use the relay: ${(e as Error).message}`);
    console.log("      Check the address and port, that the relay program is running, and that the TCP port is open in the server's");
    console.log("      firewall AND in the cloud provider's network rules (security group / security list).");
    return 1;
  }
  console.log(`PASS  TCP: connected and opened a test room (${a.ms.toFixed(0)} ms)`);

  const tcpRtts: number[] = [];
  const pendingTcp = new Map<number, number>();
  b.ws.on("message", (d: RawData, isBinary: boolean) => isBinary && b!.ws.send(d as Buffer, { binary: true })); // the "Singer" echoes
  a.ws.on("message", (d: RawData, isBinary: boolean) => {
    if (!isBinary) return;
    const f = decodeTunnelFrame(new Uint8Array(d as Buffer));
    if ("error" in f) return;
    const sent = pendingTcp.get(f.stream);
    if (sent !== undefined) tcpRtts.push(now() - sent), pendingTcp.delete(f.stream);
  });
  for (let i = 1; i <= TCP_PROBES; i++) {
    pendingTcp.set(i, now());
    a.ws.send(encodeTunnelFrame({ type: TunnelType.Data, stream: i, channel: TunnelChannel.Control, payload: new Uint8Array(64) }));
    await sleep(100);
  }
  await sleep(1500);
  console.log(`${tcpRtts.length === TCP_PROBES ? "PASS" : "FAIL"}  TCP path (control, take copy, backing): ${tcpRtts.length}/${TCP_PROBES} frames came back; ${stats(tcpRtts)}`);

  // ---- 2. talkback over UDP ----
  const ip = net.isIP(host) ? host : (await lookup(host, { family: 4 })).address;
  const udpA = dgram.createSocket("udp4");
  const udpB = dgram.createSocket("udp4");
  await Promise.all([udpA, udpB].map((s) => new Promise<void>((r) => s.bind(0, () => r()))));
  const toRelay = (s: dgram.Socket, ticket: Buffer, payload: Uint8Array) => s.send(addTicket(ticket, payload), a!.ready.udpPort, ip);
  // keep-alives first: the relay learns both "PCs'" public addresses
  for (let i = 0; i < 3; i++) {
    toRelay(udpA, a.ready.ticket, new Uint8Array(0));
    toRelay(udpB, b.ready.ticket, new Uint8Array(0));
    await sleep(100);
  }
  udpB.on("message", (d) => toRelay(udpB, b!.ready.ticket, d)); // the "Singer" echoes each talkback packet
  const udpRtts: number[] = [];
  const pendingUdp = new Map<number, number>();
  udpA.on("message", (d) => {
    if (d.length < 4) return;
    const seq = d.readUInt32BE(0);
    const sent = pendingUdp.get(seq);
    if (sent !== undefined) udpRtts.push(now() - sent), pendingUdp.delete(seq);
  });
  for (let seq = 1; seq <= UDP_PROBES; seq++) {
    const p = Buffer.alloc(UDP_PAYLOAD);
    p.writeUInt32BE(seq, 0);
    pendingUdp.set(seq, now());
    toRelay(udpA, a.ready.ticket, p);
    await sleep(UDP_SPACING_MS);
  }
  await sleep(2000);
  const lost = UDP_PROBES - udpRtts.length;
  const udpOk = udpRtts.length > 0;
  console.log(`${udpOk ? "PASS" : "FAIL"}  UDP path (talkback): ${udpRtts.length}/${UDP_PROBES} packets came back, loss ${((lost / UDP_PROBES) * 100).toFixed(0)} %; ${stats(udpRtts)}`);
  if (!udpOk) {
    console.log("      TCP works but UDP does not: open UDP port " + a.ready.udpPort + " in the server's firewall AND the cloud network rules,");
    console.log("      or this network blocks UDP (some campus/office Wi-Fi). Recording and the take copy would still work; talkback would not.");
  }
  console.log("      (Both test 'PCs' are this PC: the round trip is about what a Producer and a Singer with this kind of connection would see.)");

  for (const s of [udpA, udpB]) s.close();
  a.ws.close();
  b.ws.close();
  return tcpRtts.length === TCP_PROBES && udpOk ? 0 : 1;
}

main().then(
  (code) => setTimeout(() => process.exit(code), 100),
  (e) => (console.error(`relay check failed: ${(e as Error).message}`), process.exit(1)),
);
