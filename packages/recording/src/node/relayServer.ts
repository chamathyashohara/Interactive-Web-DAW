/**
 * The relay server for internet mode (ADR-006). It runs on a public machine; both PCs connect OUT to it.
 *
 * Two sides:
 *  - WebSocket (TCP): rooms, and tunnel frames for control, take copy and backing (step 2a).
 *  - UDP: talkback datagrams, routed by the UDP ticket each PC gets when it joins (step 2b, see onDatagram and relayUdp.ts).
 *
 * Rooms over WebSocket:
 *  - A room is named by the SHA-256 of the pairing code the DAW already shows (`relayRoomKey`), so the relay never learns the code.
 *  - TEXT messages are the relay's own control, as JSON:
 *      PC -> relay:  {"t":"create","room":<key>}   (Producer)      {"t":"join","room":<key>}   (Singer)
 *      relay -> PC:  {"t":"ready","role":"producer"|"singer","peer":true|false}
 *                    {"t":"peer","present":true|false}             the other PC arrived or left
 *                    {"t":"error","code":<word>,"text":<sentence>} then the relay closes the WebSocket
 *  - BINARY messages are tunnel frames (tunnelFrame.ts). The relay forwards them to the other PC unread.
 *
 * Rules: the first message must be create/join within `helloTimeoutMs`; one Producer and one Singer per room; a Singer may leave and
 * rejoin (reconnect); when the Producer leaves the room is closed; a room with no Singer for `roomIdleMs` expires; wrong joins are
 * limited per IP address (a 6-digit code could otherwise be guessed); frames larger than a tunnel frame are refused by `ws` itself.
 */
import { createHash } from "node:crypto";
import dgram from "node:dgram";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { TUNNEL_HEADER_BYTES, TUNNEL_MAX_PAYLOAD } from "../tunnelFrame";
import { normalizeAddress } from "./clock";
import { makeUdpTicket, splitDatagram, ticketKey } from "./relayUdp";

/** The room key both PCs compute from the pairing code. The prefix makes the hash specific to this use. */
export function relayRoomKey(pairingCode: string): string {
  return createHash("sha256").update(`rr-relay-v1:${pairingCode}`).digest("hex");
}

export interface RelayServerOptions {
  port: number; // 0 = any free port (tests)
  udpPort?: number; // talkback relay port; default: the same number as the TCP port (0 = any free port, tests)
  host?: string; // default: all interfaces (a public relay must be reachable)
  helloTimeoutMs?: number; // default 5 s
  roomIdleMs?: number; // default 10 min, the same as the pairing code's lifetime
  maxRooms?: number; // default 100
  maxWrongJoinsPerMinute?: number; // per IP address, default 10
  maxBufferedBytes?: number; // a PC that cannot keep up is disconnected, default 8 MiB
}

export interface RelayStats {
  rooms: number;
  tickets: number; // UDP tickets currently valid (one per PC in a room)
  framesForwarded: number;
  framesDropped: number; // a frame arrived while the other PC was absent
  refusedJoins: number;
  udpForwarded: number; // talkback datagrams passed to the other PC
  udpKeepAlives: number; // ticket-only datagrams (they only refresh the sender's address)
  udpDropped: number; // malformed, unknown/expired ticket, or the other PC's address not known yet
}

type Role = "producer" | "singer";
interface Room {
  key: string;
  producer: WebSocket;
  singer: WebSocket | null;
  aloneSince: number; // when the Singer was last absent (for expiry)
  /** Each PC's public UDP address as the relay sees it (after its home router), learned from its own datagrams. */
  udp: { producer: UdpAddr | null; singer: UdpAddr | null };
}
interface UdpAddr {
  address: string;
  port: number;
}

export class RelayServer {
  private wss: WebSocketServer | null = null;
  private udp: dgram.Socket | null = null;
  private rooms = new Map<string, Room>();
  /** UDP ticket (hex) -> the room and the PC it was given to. Step 2b-3 uses it to route talkback datagrams. */
  private tickets = new Map<string, { room: Room; role: Role }>();
  private wrongJoins = new Map<string, number[]>(); // ip -> times of wrong joins in the last minute
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly o: Required<Omit<RelayServerOptions, "host" | "udpPort">> & { host?: string; udpPort?: number };
  private _stats: RelayStats = { rooms: 0, tickets: 0, framesForwarded: 0, framesDropped: 0, refusedJoins: 0, udpForwarded: 0, udpKeepAlives: 0, udpDropped: 0 };

  constructor(opts: RelayServerOptions) {
    this.o = {
      helloTimeoutMs: 5000, roomIdleMs: 600_000, maxRooms: 100, maxWrongJoinsPerMinute: 10, maxBufferedBytes: 8 << 20, ...opts,
    };
  }

  /** The TCP port actually bound (useful when started on port 0). */
  get port(): number {
    return (this.wss?.address() as AddressInfo | undefined)?.port ?? 0;
  }

  /** The UDP (talkback) port actually bound. */
  get udpPort(): number {
    return this.udp?.address().port ?? 0;
  }

  stats(): RelayStats {
    return { ...this._stats, rooms: this.rooms.size, tickets: this.tickets.size };
  }

  async start(): Promise<void> {
    // 1. The WebSocket (TCP) side: rooms and tunnel frames.
    const wss = new WebSocketServer({ port: this.o.port, host: this.o.host, maxPayload: TUNNEL_HEADER_BYTES + TUNNEL_MAX_PAYLOAD });
    await new Promise<void>((resolve, reject) => {
      wss.once("error", reject);
      wss.once("listening", () => resolve());
    });
    this.wss = wss;
    wss.on("connection", (ws, req) => this.onConnection(ws, normalizeAddress(req.socket.remoteAddress)));

    // 2. The UDP side: talkback datagrams (ADR-006: talkback stays real UDP over the internet).
    const udp = dgram.createSocket("udp4");
    try {
      await new Promise<void>((resolve, reject) => {
        udp.once("error", reject);
        udp.bind({ port: this.o.udpPort ?? this.port, address: this.o.host }, () => resolve());
      });
    } catch (e) {
      await new Promise<void>((r) => wss.close(() => r()));
      this.wss = null;
      throw e;
    }
    udp.on("error", () => {}); // a failed send to one PC must never stop the relay
    udp.on("message", (d, from) => this.onDatagram(d, from));
    this.udp = udp;

    this.sweepTimer = setInterval(() => this.sweep(), Math.min(1000, this.o.roomIdleMs));
  }

  async close(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const ws of this.wss?.clients ?? []) ws.terminate();
    this.rooms.clear();
    this.tickets.clear();
    await new Promise<void>((r) => (this.udp ? this.udp.close(() => r()) : r()));
    this.udp = null;
    await new Promise<void>((r) => (this.wss ? this.wss.close(() => r()) : r()));
    this.wss = null;
  }

  // ---- one PC connects ----
  private onConnection(ws: WebSocket, ip: string): void {
    let room: Room | null = null;
    let role: Role | null = null;
    let ticket = ""; // this PC's UDP ticket, given when it joins a room
    const hello = setTimeout(() => refuse(ws, "timeout", "no create/join message arrived in time"), this.o.helloTimeoutMs);

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        // A tunnel frame: forward it unread to the other PC of the room.
        if (!room || !role) return refuse(ws, "not-in-room", "send create or join first");
        const other = role === "producer" ? room.singer : room.producer;
        if (!other || other.readyState !== WebSocket.OPEN) return void this._stats.framesDropped++;
        if (other.bufferedAmount > this.o.maxBufferedBytes) return refuse(other, "too-slow", "this PC could not keep up with the data");
        other.send(data, { binary: true });
        this._stats.framesForwarded++;
        return;
      }
      if (room) return refuse(ws, "bad-message", "already in a room"); // control text after joining is not used yet
      const msg = parseHello(data);
      if (!msg) return refuse(ws, "bad-message", "expected {\"t\":\"create\"|\"join\",\"room\":<64 hex digits>}");
      clearTimeout(hello);
      const joined = msg.t === "create" ? this.create(ws, msg.room) : this.join(ws, msg.room, ip);
      if (typeof joined === "string") return; // refused (already answered)
      room = joined;
      role = msg.t === "create" ? "producer" : "singer";
      ticket = ticketKey(makeUdpTicket()); // a new ticket for every join, so a rejoining Singer never reuses an old one
      this.tickets.set(ticket, { room, role });
      send(ws, { t: "ready", role, peer: role === "producer" ? room.singer !== null : true, udpTicket: ticket, udpPort: this.udpPort });
    });

    ws.on("close", () => {
      clearTimeout(hello);
      if (ticket) this.tickets.delete(ticket); // a ticket is only valid while its PC is connected
      if (room && role) this.leave(room, role, ws);
    });
    ws.on("error", () => ws.terminate());
  }

  private create(ws: WebSocket, key: string): Room | string {
    if (this.rooms.has(key)) return refuse(ws, "room-taken", "a session with this code is already open on the relay");
    if (this.rooms.size >= this.o.maxRooms) return refuse(ws, "relay-full", "the relay has too many sessions open");
    const room: Room = { key, producer: ws, singer: null, aloneSince: Date.now(), udp: { producer: null, singer: null } };
    this.rooms.set(key, room);
    return room;
  }

  private join(ws: WebSocket, key: string, ip: string): Room | string {
    if (this.tooManyWrongJoins(ip)) {
      this._stats.refusedJoins++;
      return refuse(ws, "too-many-attempts", "too many wrong codes from this address; wait a minute");
    }
    const room = this.rooms.get(key);
    if (!room) {
      this.noteWrongJoin(ip);
      this._stats.refusedJoins++;
      return refuse(ws, "no-room", "no session with this code on the relay (check the code, or the Producer has not started it)");
    }
    if (room.singer && room.singer.readyState === WebSocket.OPEN) {
      this._stats.refusedJoins++;
      return refuse(ws, "room-full", "a Singer is already in this session");
    }
    room.singer = ws;
    send(room.producer, { t: "peer", present: true });
    return room;
  }

  private leave(room: Room, role: Role, ws: WebSocket): void {
    if (role === "producer" && room.producer === ws) {
      this.rooms.delete(room.key);
      room.udp.producer = null; // nothing more is forwarded to the Producer
      if (room.singer) refuse(room.singer, "producer-left", "the Producer left the session");
    } else if (role === "singer" && room.singer === ws) {
      room.singer = null;
      room.udp.singer = null; // a rejoining Singer must send again (with its new ticket) before it receives talkback
      room.aloneSince = Date.now();
      if (room.producer.readyState === WebSocket.OPEN) send(room.producer, { t: "peer", present: false });
    }
  }

  // ---- one talkback datagram arrives (step 2b-3) ----
  /**
   * 1. Take the ticket off (splitDatagram); refuse anything malformed or with a ticket that is not valid now.
   * 2. Remember where it came from: that is the PC's public address after its home router, and the only address the router will
   *    let replies through to. Updated on every datagram, so a PC whose router changes its port keeps working.
   * 3. A ticket alone is a keep-alive: it only refreshes the address (and keeps the router's mapping open).
   * 4. Otherwise send the media packet, unchanged and without the ticket, to the other PC's remembered address.
   */
  private onDatagram(d: Buffer, from: dgram.RemoteInfo): void {
    const dg = splitDatagram(d);
    const entry = dg ? this.tickets.get(dg.ticket) : undefined;
    if (!dg || !entry) return void this._stats.udpDropped++;

    const { room, role } = entry;
    room.udp[role] = { address: from.address, port: from.port };
    if (dg.payload.length === 0) return void this._stats.udpKeepAlives++;

    const other = room.udp[role === "producer" ? "singer" : "producer"];
    if (!other || !this.udp) return void this._stats.udpDropped++;
    this.udp.send(dg.payload, other.port, other.address);
    this._stats.udpForwarded++;
  }

  /** Closes rooms whose Singer has been absent for too long. */
  private sweep(): void {
    const now = Date.now();
    for (const room of this.rooms.values()) {
      if (!room.singer && now - room.aloneSince > this.o.roomIdleMs) refuse(room.producer, "expired", "no Singer joined in time");
    }
    for (const [ip, times] of this.wrongJoins) {
      const recent = times.filter((t) => now - t < 60_000);
      if (recent.length) this.wrongJoins.set(ip, recent);
      else this.wrongJoins.delete(ip);
    }
  }

  private noteWrongJoin(ip: string): void {
    this.wrongJoins.set(ip, [...(this.wrongJoins.get(ip) ?? []), Date.now()]);
  }
  private tooManyWrongJoins(ip: string): boolean {
    const now = Date.now();
    return (this.wrongJoins.get(ip) ?? []).filter((t) => now - t < 60_000).length >= this.o.maxWrongJoinsPerMinute;
  }
}

export async function startRelayServer(opts: RelayServerOptions): Promise<RelayServer> {
  const s = new RelayServer(opts);
  await s.start();
  return s;
}

// ---- helpers ----
function send(ws: WebSocket, msg: object): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

/** Answers with an error and closes. Returns a string so callers can `return refuse(...)` from a function returning Room | string. */
function refuse(ws: WebSocket, code: string, text: string): string {
  send(ws, { t: "error", code, text });
  ws.close(4000, code);
  return code;
}

function parseHello(data: RawData): { t: "create" | "join"; room: string } | null {
  try {
    const m = JSON.parse(data.toString()) as { t?: unknown; room?: unknown };
    if ((m.t === "create" || m.t === "join") && typeof m.room === "string" && /^[0-9a-f]{64}$/.test(m.room)) return { t: m.t, room: m.room };
  } catch {
    /* not JSON */
  }
  return null;
}
