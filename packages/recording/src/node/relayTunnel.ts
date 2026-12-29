/**
 * The tunnel on each PC for internet mode (ADR-006, step 3). It connects OUT to the relay and makes the other PC look local, so the
 * DAW's recording code (control link, talkback, take copy, backing track) runs unchanged.
 *
 *   Singer's PC                                                     Producer's PC
 *   DAW joins 127.0.0.1:52000 ──► Singer tunnel ══ relay ══ Producer tunnel ──► DAW listening on 127.0.0.1:52000..52003
 *
 * Ports: the four channels use base+0 (control TCP), +1 (talkback UDP), +2 (take copy TCP), +3 (backing HTTP). The Producer's DAW sends the
 * take-copy and backing port numbers inside its messages, so BOTH tunnels use the same base (default 52000).
 *
 * TCP channels (step 3a/3b): each connection the Singer's DAW opens to its tunnel gets a stream number; the tunnel sends OPEN, then DATA
 * pieces, then CLOSE, as tunnel frames over the WebSocket. The Producer's tunnel opens a real connection to its DAW for every OPEN.
 *
 * Talkback (step 3c): real UDP. Each tunnel has a LOCAL socket that talks to its own DAW, and an OUTWARD socket that talks to the relay's UDP
 * port, putting the relay's ticket in front of every datagram and sending a ticket-only keep-alive so the home router keeps the way open.
 */
import dgram from "node:dgram";
import { lookup } from "node:dns/promises";
import net from "node:net";
import { WebSocket, type RawData } from "ws";
import { TunnelChannel, TunnelType, decodeTunnelFrame, encodeTunnelFrame, splitPayload } from "../tunnelFrame";
import { BulkPacer } from "./bulkPacer";
import { type Logger, nullLogger } from "./log";
import { relayRoomKey } from "./relayServer";
import { addTicket } from "./relayUdp";

export type TunnelRole = "producer" | "singer";

export interface RelayTunnelOptions {
  /** the relay: "host", "host:port", "ws://host:port" or "wss://host"; default port 52100 */
  relay: string;
  /** the 6-digit pairing code the Producer's DAW shows (the room is named by its hash) */
  pairingCode: string;
  role: TunnelRole;
  /** the DAW's control port; the four channels are base..base+3. Default 52000. Must be the same on both PCs. */
  basePort?: number;
  /** Producer: where its DAW listens. Singer: the address its DAW joins (the tunnel listens there). Default 127.0.0.1. */
  localAddress?: string;
  keepAliveMs?: number; // default 5000
  connectTimeoutMs?: number; // default 10000
  log?: Logger;
}

export interface TunnelStats {
  connectionsOpened: number;
  connectionsClosed: number;
  framesSent: number;
  framesReceived: number;
  framesRefused: number; // malformed, or for a connection that no longer exists
  talkbackToRelay: number;
  talkbackFromRelay: number;
  talkbackDropped: number; // not from the relay, or nowhere to deliver it yet
  // bulk pacing (take copy, backing track): see bulkPacer.ts
  bulkQueuedBytes: number; // bulk data waiting in this tunnel for its turn
  bulkRate: number; // bytes per second the pacer allows now
  bulkRateCuts: number; // times the pacer slowed bulk data because the queue to the relay grew
  bulkDroppedBytes: number; // queued take-copy data dropped because the Singer's DAW abandoned that connection
  relayRttMs: number; // last round trip to the relay (WebSocket ping), 0 before the first
  relayBaseRttMs: number; // lowest recent round trip: the path without our own queue
}

export type TunnelEvent = { kind: "peer"; present: boolean } | { kind: "closed"; text: string };

// Control channel: stop reading the local connection while more than 1 MiB waits to go to the relay (it never gets near this).
const PAUSE_ABOVE = 1 << 20;
const RESUME_BELOW = 256 << 10;
// Bulk channels (take copy, backing). Found in T-22b: letting them fill the WebSocket put seconds of queue in front of control messages and
// talkback on a phone hotspot. Now they wait in their own queue, at most BULK_WS_HIGH of them is handed to the WebSocket at a time, and the
// pacer sets their rate from the round trip to the relay.
const BULK_WS_HIGH = 64 << 10;
// Stop reading a local bulk connection when about BULK_QUEUE_SECONDS of data waits at the current rate (32 KiB to 256 KiB), and read it
// again below half of that. T-22b: a fixed 256 KiB took 13-16 s to drain at a hotspot's 16-20 KB/s, longer than the DAW sender's 10 s
// reply timeout, so the sender gave up on data that was still on its way.
const BULK_QUEUE_SECONDS = 1;
const BULK_QUEUE_MIN = 32 << 10;
const BULK_QUEUE_MAX = 256 << 10;
const BULK_TICK_MS = 10;
const RTT_PROBE_MS = 500;
const BULK_ACTIVE_MS = 2000; // bulk data sent within this long = a copy is running (the pacer may change the rate)
const BULK_IDLE_RESTART_MS = 5000; // a copy that starts after this long idle begins with slow start again
const isBulk = (c: TunnelChannel): boolean => c === TunnelChannel.TakeCopy || c === TunnelChannel.Backing;

export class RelayTunnel {
  private ws: WebSocket | null = null;
  private streams = new Map<number, net.Socket>();
  private nextStream = 1;
  private servers: net.Server[] = [];
  private local: dgram.Socket | null = null; // talks to this PC's DAW
  private outward: dgram.Socket | null = null; // talks to the relay
  private relayUdp: { address: string; port: number } | null = null;
  private ticket: Buffer = Buffer.alloc(0);
  private dawUdp: { address: string; port: number } | null = null; // Singer: where its DAW's talkback socket is
  private keepAlive: NodeJS.Timeout | null = null;
  private paused = new Set<net.Socket>();
  private resumeTimer: NodeJS.Timeout | null = null;
  private pacer = new BulkPacer();
  private bulkQueue: Uint8Array[] = []; // encoded bulk frames, in order
  private bulkBytes = 0;
  private bulkPaused = new Set<net.Socket>();
  private bulkTimer: NodeJS.Timeout | null = null;
  private probeTimer: NodeJS.Timeout | null = null;
  private pingSentAt = 0;
  private lastBulkAt = 0; // performance.now() of the last bulk frame sent, 0 = never
  private _stats: TunnelStats = {
    connectionsOpened: 0, connectionsClosed: 0, framesSent: 0, framesReceived: 0, framesRefused: 0,
    talkbackToRelay: 0, talkbackFromRelay: 0, talkbackDropped: 0,
    bulkQueuedBytes: 0, bulkRate: 0, bulkRateCuts: 0, bulkDroppedBytes: 0, relayRttMs: 0, relayBaseRttMs: 0,
  };
  private stopped = false;
  private readonly base: number;
  private readonly localAddress: string;
  private readonly log: Logger;
  /** the other PC is in the room (Producer side; the Singer can only join while the Producer is there) */
  peerPresent = false;
  /** the last error the relay or the network reported, in words */
  lastError = "";
  onEvent: (e: TunnelEvent) => void = () => {};

  constructor(private o: RelayTunnelOptions) {
    this.base = o.basePort ?? 52000;
    this.localAddress = o.localAddress ?? "127.0.0.1";
    this.log = o.log ?? nullLogger;
  }

  stats(): TunnelStats {
    const p = this.pacer.state();
    return { ...this._stats, bulkQueuedBytes: this.bulkBytes, bulkRate: Math.round(p.rate), bulkRateCuts: p.decreases, relayRttMs: p.rttMs, relayBaseRttMs: p.baseRttMs };
  }

  /** Connects to the relay and joins the room. Resolves "" when ready, or an error in words. */
  async start(): Promise<string> {
    const url = relayUrl(this.o.relay);
    if (!url) return `"${this.o.relay}" is not a relay address (use host, host:port or ws://host:port)`;
    if (!/^\d{6}$/.test(this.o.pairingCode)) return "the pairing code must be 6 digits";

    // 1. WebSocket to the relay, then create (Producer) or join (Singer) the room named by the code's hash.
    const ws = new WebSocket(url, { handshakeTimeout: this.o.connectTimeoutMs ?? 10000 });
    this.ws = ws;
    const ready = await new Promise<{ udpTicket: string; udpPort: number; peer: boolean } | string>((resolve) => {
      const fail = (text: string) => resolve(text);
      ws.once("error", (e) => fail(`cannot reach the relay at ${url}: ${e.message}`));
      ws.once("close", () => fail(this.lastError || "the relay closed the connection"));
      ws.once("open", () => ws.send(JSON.stringify({ t: this.o.role === "producer" ? "create" : "join", room: relayRoomKey(this.o.pairingCode) })));
      ws.on("message", (d: RawData, isBinary: boolean) => {
        if (isBinary) return;
        const m = parseJson(d);
        if (m?.t === "ready" && typeof m.udpTicket === "string" && typeof m.udpPort === "number") resolve({ udpTicket: m.udpTicket, udpPort: m.udpPort, peer: m.peer === true });
        else if (m?.t === "error") this.lastError = `relay: ${String(m.text ?? m.code)}`;
      });
    });
    ws.removeAllListeners();
    if (typeof ready === "string") {
      ws.terminate();
      this.ws = null;
      return ready;
    }
    this.ticket = Buffer.from(ready.udpTicket, "hex");
    this.peerPresent = ready.peer;
    ws.on("message", (d: RawData, isBinary: boolean) => (isBinary ? this.onFrame(toBytes(d)) : this.onText(d)));
    ws.on("close", () => this.shutdown(this.lastError || "the connection to the relay closed"));
    ws.on("error", (e) => (this.lastError = `relay connection: ${e.message}`));
    // Round trip to the relay twice a second (the relay answers pings by itself): this is what the bulk pacer steers by.
    ws.on("pong", () => {
      if (this.pingSentAt) this.pacer.onRtt(performance.now() - this.pingSentAt, this.bulkActive());
      this.pingSentAt = 0;
    });
    this.probeTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (this.pingSentAt) {
        // The last ping is still out. Its round trip is at least this long already, so tell the pacer (it slows bulk data down).
        const waited = performance.now() - this.pingSentAt;
        if (waited > 1000) this.pacer.onRtt(waited, this.bulkActive());
        return;
      }
      this.pingSentAt = performance.now();
      ws.ping();
    }, RTT_PROBE_MS);

    // 2. Talkback sockets, and (Singer) the local TCP ports the DAW connects to.
    try {
      const relayHost = new URL(url).hostname.replace(/^\[|\]$/g, "");
      const ip = net.isIP(relayHost) ? relayHost : (await lookup(relayHost, { family: 4 })).address;
      this.relayUdp = { address: ip, port: ready.udpPort };
      await this.openTalkback();
      if (this.o.role === "singer") await this.listenForDaw();
    } catch (e) {
      await this.stop();
      return `cannot open the local ports: ${(e as Error).message}`;
    }
    this.log.log("info", "relay", "tunnel_ready", "tunnel ready", { role: this.o.role, relay: url, base: this.base });
    return "";
  }

  async stop(): Promise<void> {
    if (this.ws) this.ws.close();
    this.shutdown("stopped");
  }

  // ---- TCP channels: the Singer's tunnel accepts its DAW's connections (step 3a) ----
  private async listenForDaw(): Promise<void> {
    for (const channel of [TunnelChannel.Control, TunnelChannel.TakeCopy, TunnelChannel.Backing]) {
      const server = net.createServer((sock) => {
        const stream = this.nextStream++;
        this.streams.set(stream, sock);
        this._stats.connectionsOpened++;
        this.sendFrame(TunnelType.Open, stream, channel);
        this.wire(sock, stream, channel);
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host: this.localAddress, port: this.base + channel, exclusive: true }, () => resolve());
      });
      this.servers.push(server);
    }
  }

  // ---- TCP channels: the Producer's tunnel connects to its DAW for every OPEN (step 3b) ----
  private openToDaw(stream: number, channel: TunnelChannel): void {
    if (this.streams.has(stream) || channel === TunnelChannel.Talkback) return void this._stats.framesRefused++;
    const sock = net.connect({ host: this.localAddress, port: this.base + channel }); // writes made before it connects are queued by Node
    this.streams.set(stream, sock);
    this._stats.connectionsOpened++;
    this.wire(sock, stream, channel);
  }

  /** Both sides: a local connection's bytes become DATA frames; its end becomes CLOSE. */
  private wire(sock: net.Socket, stream: number, channel: TunnelChannel): void {
    sock.setNoDelay(true);
    const bulk = isBulk(channel);
    sock.on("data", (d: Buffer) => {
      if (bulk) {
        for (const part of splitPayload(d)) this.queueBulk(TunnelType.Data, stream, channel, part);
        if (this.bulkBytes > this.bulkQueueHigh()) (sock.pause(), this.bulkPaused.add(sock));
        return;
      }
      for (const part of splitPayload(d)) this.sendFrame(TunnelType.Data, stream, channel, part);
      if (this.ws && this.ws.bufferedAmount > PAUSE_ABOVE) this.pause(sock);
    });
    sock.on("error", () => {}); // "close" follows
    sock.on("close", () => {
      this.paused.delete(sock);
      this.bulkPaused.delete(sock);
      if (this.streams.get(stream) !== sock) return; // closed because the other side said CLOSE: nothing to send
      this.streams.delete(stream);
      this._stats.connectionsClosed++;
      if (bulk && this.o.role === "singer" && channel === TunnelChannel.TakeCopy) {
        // The Singer's DAW closes a take-copy connection only after the producer's verdict (all data delivered) or when it gives up and
        // will resume on a new connection. Either way nothing still queued for it is wanted: drop it and say CLOSE now, so the producer
        // frees the transfer at once instead of answering "another transfer is running" until the old data has drained (T-22b).
        this.dropQueued(stream);
        this.sendFrame(TunnelType.Close, stream, channel);
      } else if (bulk) this.queueBulk(TunnelType.Close, stream, channel); // after the data still waiting, never before it
      else this.sendFrame(TunnelType.Close, stream, channel);
    });
  }

  /** Removes the frames of one stream from the bulk queue (the stream number is bytes 1-4 of each frame, see tunnelFrame.ts). */
  private dropQueued(stream: number): void {
    const keep: Uint8Array[] = [];
    let dropped = 0;
    for (const f of this.bulkQueue) {
      const s = ((f[1]! << 24) >>> 0) + (f[2]! << 16) + (f[3]! << 8) + f[4]!;
      if (s === stream) dropped += f.length;
      else keep.push(f);
    }
    this.bulkQueue = keep;
    this.bulkBytes -= dropped;
    this._stats.bulkDroppedBytes += dropped;
  }

  /** Bulk data waits in its own queue; pumpBulk() sends it when the pacer and the WebSocket allow. */
  private queueBulk(type: TunnelType, stream: number, channel: TunnelChannel, payload: Uint8Array = new Uint8Array(0)): void {
    if (!this.bulkQueue.length && (this.lastBulkAt === 0 || performance.now() - this.lastBulkAt > BULK_IDLE_RESTART_MS)) this.pacer.restartAfterIdle();
    const frame = encodeTunnelFrame({ type, stream, channel, payload });
    this.bulkQueue.push(frame);
    this.bulkBytes += frame.length;
    this.pumpBulk();
  }

  private bulkQueueHigh(): number {
    return Math.min(BULK_QUEUE_MAX, Math.max(BULK_QUEUE_MIN, this.pacer.state().rate * BULK_QUEUE_SECONDS));
  }

  /** A copy is running: data is waiting, or some went out in the last two seconds. */
  private bulkActive(): boolean {
    return this.bulkBytes > 0 || (this.lastBulkAt > 0 && performance.now() - this.lastBulkAt < BULK_ACTIVE_MS);
  }

  private pumpBulk(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const now = performance.now();
    while (this.bulkQueue.length) {
      const frame = this.bulkQueue[0]!;
      if (ws.bufferedAmount > BULK_WS_HIGH || !this.pacer.take(frame.length, now)) break;
      this.bulkQueue.shift();
      this.bulkBytes -= frame.length;
      ws.send(frame);
      this._stats.framesSent++;
      this.lastBulkAt = now;
    }
    if (this.bulkBytes < this.bulkQueueHigh() / 2 && this.bulkPaused.size) {
      for (const s of this.bulkPaused) s.resume();
      this.bulkPaused.clear();
    }
    if (this.bulkQueue.length && !this.bulkTimer) {
      this.bulkTimer = setTimeout(() => {
        this.bulkTimer = null;
        this.pumpBulk();
      }, BULK_TICK_MS);
    }
  }

  private onFrame(bytes: Uint8Array): void {
    const f = decodeTunnelFrame(bytes);
    if ("error" in f) return void this._stats.framesRefused++;
    this._stats.framesReceived++;
    if (f.type === TunnelType.Open) return this.o.role === "producer" ? this.openToDaw(f.stream, f.channel) : void this._stats.framesRefused++;
    const sock = this.streams.get(f.stream);
    if (!sock) return void this._stats.framesRefused++;
    if (f.type === TunnelType.Data) sock.write(f.payload);
    else if (f.type === TunnelType.Close) {
      this.streams.delete(f.stream);
      this._stats.connectionsClosed++;
      sock.end();
    }
  }

  private onText(d: RawData): void {
    const m = parseJson(d);
    if (m?.t === "peer") {
      this.peerPresent = m.present === true;
      if (!this.peerPresent) this.closeAllStreams(); // the Singer's connections are gone with it; its DAW will reconnect
      this.onEvent({ kind: "peer", present: this.peerPresent });
    } else if (m?.t === "error") this.lastError = `relay: ${String(m.text ?? m.code)}`;
  }

  private sendFrame(type: TunnelType, stream: number, channel: TunnelChannel, payload: Uint8Array = new Uint8Array(0)): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(encodeTunnelFrame({ type, stream, channel, payload }));
    this._stats.framesSent++;
  }

  /** Backpressure: stop reading a big local transfer while the relay connection is busy, so memory stays bounded. */
  private pause(sock: net.Socket): void {
    sock.pause();
    this.paused.add(sock);
    if (this.resumeTimer) return;
    this.resumeTimer = setInterval(() => {
      if (this.ws && this.ws.bufferedAmount > RESUME_BELOW) return;
      for (const s of this.paused) s.resume();
      this.paused.clear();
      if (this.resumeTimer) clearInterval(this.resumeTimer);
      this.resumeTimer = null;
    }, 20);
  }

  // ---- talkback (step 3c) ----
  private async openTalkback(): Promise<void> {
    const outward = dgram.createSocket("udp4");
    await new Promise<void>((resolve, reject) => {
      outward.once("error", reject);
      outward.bind(0, () => resolve());
    });
    outward.on("error", () => {});
    outward.on("message", (d, from) => this.fromRelay(d, from));
    this.outward = outward;

    const local = dgram.createSocket("udp4");
    // Singer: listens where its DAW sends talkback (the "producer's" media port). Producer: any port; it sends to its DAW's media port.
    const port = this.o.role === "singer" ? this.base + 1 : 0;
    await new Promise<void>((resolve, reject) => {
      local.once("error", reject);
      local.bind({ port, address: this.localAddress, exclusive: true }, () => resolve());
    });
    local.on("error", () => {});
    local.on("message", (d, from) => this.fromDaw(d, from));
    this.local = local;

    const keep = () => this.toRelay(this.ticket);
    keep(); // the relay learns our address at once
    this.keepAlive = setInterval(keep, this.o.keepAliveMs ?? 5000);
  }

  /** A talkback packet from this PC's DAW: ticket in front, to the relay. */
  private fromDaw(d: Buffer, from: dgram.RemoteInfo): void {
    // Only this PC's DAW may send talkback. On one PC (rehearsal) the Singer's tunnel listens on 127.0.0.2, but Windows sends a packet
    // addressed to 127.0.0.2 FROM 127.0.0.1, so for a loopback tunnel any loopback source is this PC (nothing else can reach loopback).
    const fromThisPc = from.address === this.localAddress || (isLoopback(this.localAddress) && isLoopback(from.address));
    if (!fromThisPc) return void this._stats.talkbackDropped++;
    if (this.o.role === "singer") this.dawUdp = { address: from.address, port: from.port };
    else if (from.port !== this.base + 1) return void this._stats.talkbackDropped++; // Producer: only its DAW's media port
    this.toRelay(addTicket(this.ticket, d));
    this._stats.talkbackToRelay++;
  }

  /** A talkback packet from the relay: give it to this PC's DAW unchanged. */
  private fromRelay(d: Buffer, from: dgram.RemoteInfo): void {
    const r = this.relayUdp;
    if (!r || from.address !== r.address || from.port !== r.port || !this.local) return void this._stats.talkbackDropped++;
    const to = this.o.role === "singer" ? this.dawUdp : { address: this.localAddress, port: this.base + 1 };
    if (!to) return void this._stats.talkbackDropped++; // the Singer's DAW has not started talkback yet
    this.local.send(d, to.port, to.address);
    this._stats.talkbackFromRelay++;
  }

  private toRelay(b: Uint8Array): void {
    if (this.outward && this.relayUdp) this.outward.send(b, this.relayUdp.port, this.relayUdp.address);
  }

  // ---- shutting down ----
  private closeAllStreams(): void {
    for (const [stream, sock] of this.streams) {
      this.streams.delete(stream);
      this._stats.connectionsClosed++;
      sock.destroy();
    }
  }

  private shutdown(text: string): void {
    if (this.stopped) return;
    this.stopped = true;
    this.closeAllStreams();
    for (const s of this.servers) s.close();
    this.servers = [];
    if (this.keepAlive) clearInterval(this.keepAlive);
    if (this.resumeTimer) clearInterval(this.resumeTimer);
    if (this.probeTimer) clearInterval(this.probeTimer);
    if (this.bulkTimer) clearTimeout(this.bulkTimer);
    this.bulkQueue = [];
    this.bulkBytes = 0;
    this.bulkPaused.clear();
    this.local?.close();
    this.outward?.close();
    this.local = this.outward = null;
    this.ws = null;
    this.log.log("info", "relay", "tunnel_closed", text, { role: this.o.role });
    this.onEvent({ kind: "closed", text });
  }
}

/** "host", "host:port", "ws://..." or "wss://..." -> a WebSocket URL (default port 52100), or "" if it is not an address. */
export function relayUrl(input: string): string {
  const t = input.trim();
  if (!t || (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) && !/^wss?:\/\//i.test(t))) return ""; // another scheme, such as http://
  try {
    const u = new URL(/^wss?:\/\//i.test(t) ? t : `ws://${t}`);
    if (u.protocol !== "ws:" && u.protocol !== "wss:") return "";
    if (!u.port && u.protocol === "ws:") u.port = "52100";
    return u.toString().replace(/\/$/, "");
  } catch {
    return "";
  }
}

function parseJson(d: RawData): Record<string, unknown> | null {
  try {
    const m: unknown = JSON.parse(d.toString());
    return m && typeof m === "object" ? (m as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function toBytes(d: RawData): Uint8Array {
  if (Buffer.isBuffer(d)) return d;
  if (Array.isArray(d)) return Buffer.concat(d);
  return new Uint8Array(d);
}

const isLoopback = (a: string): boolean => a.startsWith("127.");
