import { describe, expect, it } from "vitest";
import { RELAY_MAX_DATAGRAM, TICKET_BYTES, addTicket, makeUdpTicket, splitDatagram, ticketKey } from "../src/node/relayUdp";

// Task 2b-1 tests (written first; the code in src/node/relayUdp.ts must make them pass).
describe("relay UDP tickets", () => {
  it("a ticket is 8 random bytes, different every time", () => {
    const a = makeUdpTicket();
    const b = makeUdpTicket();
    expect(TICKET_BYTES).toBe(8);
    expect(a.length).toBe(8);
    expect(b.length).toBe(8);
    expect(a.equals(b)).toBe(false);
  });

  it("ticketKey gives the ticket as 16 hex digits (used as a Map key)", () => {
    const t = Buffer.from([0, 1, 2, 3, 0xaa, 0xbb, 0xcc, 0xff]);
    expect(ticketKey(t)).toBe("00010203aabbccff");
  });

  it("addTicket puts the ticket in front of the media packet", () => {
    const t = Buffer.from([1, 1, 1, 1, 2, 2, 2, 2]);
    const packet = Buffer.from([9, 8, 7]);
    expect([...addTicket(t, packet)]).toEqual([1, 1, 1, 1, 2, 2, 2, 2, 9, 8, 7]);
  });

  it("splitDatagram takes the ticket off again, leaving the media packet unchanged", () => {
    const t = makeUdpTicket();
    const packet = Buffer.from([26, 0, 1, 2, 3]);
    const r = splitDatagram(addTicket(t, packet));
    expect(r).not.toBeNull();
    expect(r!.ticket).toBe(ticketKey(t));
    expect(Buffer.from(r!.payload).equals(packet)).toBe(true);
  });

  it("a datagram that is only a ticket is a keep-alive (empty payload)", () => {
    const t = makeUdpTicket();
    const r = splitDatagram(t);
    expect(r).not.toBeNull();
    expect(r!.ticket).toBe(ticketKey(t));
    expect(r!.payload.length).toBe(0);
  });

  it("refuses datagrams that are too short or too long (they come from the internet)", () => {
    expect(splitDatagram(Buffer.alloc(0))).toBeNull();
    expect(splitDatagram(Buffer.alloc(7))).toBeNull();
    expect(splitDatagram(Buffer.alloc(RELAY_MAX_DATAGRAM))).not.toBeNull();
    expect(splitDatagram(Buffer.alloc(RELAY_MAX_DATAGRAM + 1))).toBeNull();
  });
});
