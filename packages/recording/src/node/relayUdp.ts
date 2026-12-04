/**
 * UDP tickets for the talkback relay (ADR-006, step 2b).
 * When a PC joins a room, the relay gives it a random 8-byte ticket. The PC puts the ticket in front of every talkback packet it
 * sends to the relay's UDP port. The relay uses the ticket to know which room and which PC the packet is from (the IP address alone
 * is not enough behind home routers), learns that PC's public address from it, and drops packets without a valid ticket.
 */
import { randomBytes } from "node:crypto";

export const TICKET_BYTES = 8;
export const RELAY_MAX_DATAGRAM = 1500;

/** A new random ticket. Random (from the OS's secure generator) so nobody can guess another PC's ticket and inject audio. */
export function makeUdpTicket(): Buffer {
  return randomBytes(TICKET_BYTES);
}

/** The ticket as 16 hex digits, so it can be used as a Map key (a Buffer cannot: two equal Buffers are different keys). */
export function ticketKey(ticket: Uint8Array): string {
  return Buffer.from(ticket).toString("hex");
}

/** What a PC sends to the relay's UDP port: its ticket, then the media packet unchanged. */
export function addTicket(ticket: Uint8Array, packet: Uint8Array): Buffer {
  return Buffer.concat([ticket, packet]);
}

/**
 * Reads a datagram that arrived from the internet. Returns null if it cannot be ours (too short to hold a ticket, or too long),
 * otherwise the ticket (as hex) and the media packet. Exactly 8 bytes = a keep-alive: a ticket with an empty payload.
 */
export function splitDatagram(d: Uint8Array): { ticket: string; payload: Uint8Array } | null {
  if (d.length < TICKET_BYTES || d.length > RELAY_MAX_DATAGRAM) {
    return null;
  }
  return {
    ticket: ticketKey(d.subarray(0, TICKET_BYTES)),
    payload: d.subarray(TICKET_BYTES),
  };
}
