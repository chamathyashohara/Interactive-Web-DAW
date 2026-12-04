/**
 * Tunnel frames: how the four recording connections travel through the relay server (internet mode).
 *
 * The Producer listens on four ports and the Singer connects out to all four:
 *   channel 0 = control (TCP, control port), 1 = talkback (UDP, +1), 2 = take copy (TCP, +2), 3 = backing track (HTTP over TCP, +3).
 * In internet mode each PC keeps ONE WebSocket to the relay, and every piece of every connection is sent as one frame.
 * A WebSocket keeps message boundaries, so a frame needs no length field: one WebSocket message = one frame.
 *
 * Layout (6-byte header, big-endian), then the payload:
 *   byte 0      type     OPEN | DATA | CLOSE | DATAGRAM
 *   bytes 1-4   stream   which TCP connection (the Singer's side numbers them); 0 for DATAGRAM
 *   byte 5      channel  0..3 as above (says which Producer port to connect to on OPEN)
 *   bytes 6..   payload  the bytes of the connection (DATA), one UDP datagram (DATAGRAM), empty for OPEN/CLOSE
 *
 * The relay never looks inside the payload, so the recording protocols (and their C++ compatibility) are unchanged.
 * This file is pure TypeScript (no Node imports) so it can be unit-tested on its own.
 */
import { readU32, writeU32 } from "./bytes";

export const TUNNEL_HEADER_BYTES = 6;
/** Largest payload we send in one frame: bigger TCP reads are split. Keeps one slow frame from blocking talkback for long. */
export const TUNNEL_MAX_PAYLOAD = 16 * 1024;

export const TunnelType = { Open: 1, Data: 2, Close: 3, Datagram: 4 } as const;
export type TunnelType = (typeof TunnelType)[keyof typeof TunnelType];

export const TunnelChannel = { Control: 0, Talkback: 1, TakeCopy: 2, Backing: 3 } as const;
export type TunnelChannel = (typeof TunnelChannel)[keyof typeof TunnelChannel];

export interface TunnelFrame {
  type: TunnelType;
  stream: number;
  channel: TunnelChannel;
  payload: Uint8Array;
}

/** Builds one frame. Throws on a programming error (bad type/channel/stream or an oversized payload). */
export function encodeTunnelFrame(f: TunnelFrame): Uint8Array {
  if (!isType(f.type)) throw new Error(`bad tunnel frame type ${f.type}`);
  if (!isChannel(f.channel)) throw new Error(`bad tunnel channel ${f.channel}`);
  if (!Number.isInteger(f.stream) || f.stream < 0 || f.stream > 0xffffffff) throw new Error(`bad tunnel stream ${f.stream}`);
  if (f.payload.length > TUNNEL_MAX_PAYLOAD) throw new Error(`tunnel payload ${f.payload.length} B is over ${TUNNEL_MAX_PAYLOAD} B`);
  const out = new Uint8Array(TUNNEL_HEADER_BYTES + f.payload.length);
  out[0] = f.type;
  writeU32(out, 1, f.stream);
  out[5] = f.channel;
  out.set(f.payload, TUNNEL_HEADER_BYTES);
  return out;
}

/**
 * Reads one frame received from the network. Never throws: anything malformed returns an error text instead,
 * because these bytes come from outside (the same rule as the media and control parsers: check before use).
 */
export function decodeTunnelFrame(b: Uint8Array): TunnelFrame | { error: string } {
  if (b.length < TUNNEL_HEADER_BYTES) return { error: `frame too short (${b.length} B)` };
  if (b.length > TUNNEL_HEADER_BYTES + TUNNEL_MAX_PAYLOAD) return { error: `frame too long (${b.length} B)` };
  const type = b[0]!; // safe: the length check above guarantees bytes 0..5 exist
  const channel = b[5]!;
  if (!isType(type)) return { error: `unknown frame type ${type}` };
  if (!isChannel(channel)) return { error: `unknown channel ${channel}` };
  const payload = b.subarray(TUNNEL_HEADER_BYTES);
  if ((type === TunnelType.Open || type === TunnelType.Close) && payload.length > 0) return { error: "OPEN/CLOSE must have no payload" };
  return { type, stream: readU32(b, 1), channel, payload };
}

/** Splits a large TCP read into payloads no bigger than TUNNEL_MAX_PAYLOAD (no copying: views into the same buffer). */
export function splitPayload(data: Uint8Array): Uint8Array[] {
  const parts: Uint8Array[] = [];
  for (let o = 0; o < data.length; o += TUNNEL_MAX_PAYLOAD) parts.push(data.subarray(o, Math.min(o + TUNNEL_MAX_PAYLOAD, data.length)));
  return parts;
}

function isType(v: number): v is TunnelType {
  return v >= TunnelType.Open && v <= TunnelType.Datagram;
}
function isChannel(v: number): v is TunnelChannel {
  return v >= TunnelChannel.Control && v <= TunnelChannel.Backing;
}
