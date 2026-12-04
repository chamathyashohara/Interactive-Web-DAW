import { describe, expect, it } from "vitest";
import { tunnel } from "../src";

const { encodeTunnelFrame, decodeTunnelFrame, splitPayload, TunnelType, TunnelChannel, TUNNEL_MAX_PAYLOAD, TUNNEL_HEADER_BYTES } = tunnel;

describe("tunnel frames", () => {
  it("round-trips every type and channel", () => {
    for (const type of Object.values(TunnelType)) {
      for (const channel of Object.values(TunnelChannel)) {
        const payload = type === TunnelType.Data || type === TunnelType.Datagram ? new Uint8Array([1, 2, 3, 250]) : new Uint8Array(0);
        const bytes = encodeTunnelFrame({ type, stream: 0xdeadbeef, channel, payload });
        expect(decodeTunnelFrame(bytes)).toEqual({ type, stream: 0xdeadbeef, channel, payload });
      }
    }
  });

  it("has the documented byte layout (6-byte big-endian header)", () => {
    const bytes = encodeTunnelFrame({ type: TunnelType.Data, stream: 0x01020304, channel: TunnelChannel.TakeCopy, payload: new Uint8Array([9]) });
    expect([...bytes]).toEqual([2, 1, 2, 3, 4, 2, 9]);
    expect(TUNNEL_HEADER_BYTES).toBe(6);
  });

  it("refuses bad input from the network without throwing", () => {
    expect(decodeTunnelFrame(new Uint8Array(5))).toHaveProperty("error"); // too short
    expect(decodeTunnelFrame(new Uint8Array([9, 0, 0, 0, 1, 0]))).toHaveProperty("error"); // unknown type
    expect(decodeTunnelFrame(new Uint8Array([2, 0, 0, 0, 1, 7]))).toHaveProperty("error"); // unknown channel
    expect(decodeTunnelFrame(new Uint8Array([1, 0, 0, 0, 1, 0, 42]))).toHaveProperty("error"); // OPEN with a payload
    expect(decodeTunnelFrame(new Uint8Array(TUNNEL_HEADER_BYTES + TUNNEL_MAX_PAYLOAD + 1).fill(2, 0, 1))).toHaveProperty("error"); // too long
  });

  it("refuses to build an invalid frame (programming error)", () => {
    expect(() => encodeTunnelFrame({ type: 7 as never, stream: 1, channel: 0, payload: new Uint8Array(0) })).toThrow();
    expect(() => encodeTunnelFrame({ type: TunnelType.Data, stream: -1, channel: 0, payload: new Uint8Array(0) })).toThrow();
    expect(() => encodeTunnelFrame({ type: TunnelType.Data, stream: 1, channel: 0, payload: new Uint8Array(TUNNEL_MAX_PAYLOAD + 1) })).toThrow();
  });

  it("splits a large read into pieces that fit, keeping every byte in order", () => {
    const data = new Uint8Array(TUNNEL_MAX_PAYLOAD * 2 + 100).map((_, i) => i & 0xff);
    const parts = splitPayload(data);
    expect(parts.map((p) => p.length)).toEqual([TUNNEL_MAX_PAYLOAD, TUNNEL_MAX_PAYLOAD, 100]);
    expect(Buffer.concat(parts)).toEqual(Buffer.from(data));
    expect(splitPayload(new Uint8Array(0))).toEqual([]);
  });
});
