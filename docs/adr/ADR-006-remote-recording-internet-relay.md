# ADR-006: Remote recording over the internet through a split relay (TCP + real UDP)

**Status:** accepted, being implemented. **Date:** 4 December 2026. **Component:** 4 (remote recording).

## Context

The panel (3 November 2026) noted that remote recording works only on a local network. The Producer listens on four ports
(52000 control TCP, 52001 talkback UDP, 52002 take copy TCP, 52003 backing track HTTP) and the Singer connects to them by IP address.
Across two home networks this fails: both PCs are behind NAT routers and neither can accept an incoming connection.

The research idea of Component 4 is **latency tolerance**: the audio that is **kept** (each PC's own master WAV) never crosses the
network; only the audio that is **heard** (talkback) does, and it is allowed to be late or lost and is handled by our own jitter buffer
and loss concealment. Experiments RQ1/RQ2 measure exactly that behaviour under loss and jitter.

## Options considered

| Option | Why not chosen (or chosen) |
|---|---|
| VPN only (Tailscale/ZeroTier) | Kept as the quick test and fallback, but it is someone else's product, not a design of this component. |
| TURN (coturn, RFC 5766) | Standard, but needs a TURN client written into the DAW; heavy for the time left. |
| WebRTC peer-to-peer | Rejected already in ADR-004: it replaces our protocol and its jitter/latency cannot be measured the way the research needs. |
| One WebSocket for everything | Simple, but talkback would then travel over TCP: a lost packet becomes a **delay** (head-of-line blocking), not a loss, so the internet results would no longer test our jitter buffer and concealment the same way as on the LAN. |
| **Split relay: TCP channels over a WebSocket, talkback over a UDP relay port** | **Chosen.** Talkback stays real UDP end to end, so the research conditions are the same on LAN and internet. |

## Decision

- A small Node **relay server** on a public machine. Both PCs connect **out** to it, so no router or firewall set-up is needed.
- **TCP channels** (control, take copy, backing): one WebSocket per PC. Each piece of each connection is a tunnel frame
  (`packages/recording/src/tunnelFrame.ts`, 6-byte header). The relay forwards binary frames without reading them.
  Text messages on the same WebSocket are the relay's own control (create, join, peer joined/left).
- **Talkback**: datagrams to the relay's UDP port, each prefixed with a random **UDP ticket** the relay gave that PC when it joined.
  The relay learns each PC's public UDP address from its datagrams (this works through NAT) and forwards the media packet unchanged.
  A keep-alive datagram every few seconds keeps the NAT mapping open.
- **Room = the pairing code the DAW already shows.** The PCs send only a SHA-256 hash of the code, so the relay never learns the code;
  the code itself is still checked end to end by the control link (`controlLink.ts`), as on the LAN. The user types the server address
  and the same 6-digit code as today.
- **The existing recording code is unchanged.** On each PC a local tunnel stands in for the other PC on `127.0.0.1`.

## Limits and security (stated, not hidden)

- `wss://` (TLS) protects the WebSocket to the relay, but the relay **can read** the traffic: this is not end-to-end encryption.
  The talkback UDP is not encrypted (as on the LAN).
- A 6-digit code hashed with SHA-256 can be found by trying all 1 000 000 codes; the relay therefore limits wrong join attempts,
  and the code still expires after 10 minutes and is single-use in the control link.
- The relay adds delay (two network legs instead of one). The clock-offset uncertainty and the automatic start lead (ADR-022 of the
  C++ component) grow with it; the take content is not affected.
- One Singer per room, as in the rest of the component.

## Consequences

- Remote recording works between any two networks that can reach the relay.
- The same experiments (alignment, latency, loss sweep) can be run on LAN, VPN and relay and compared directly.
- The relay needs one public TCP port and one public UDP port (a small VPS). A TCP-only host (for example a Cloudflare tunnel) cannot
  carry the talkback, by design.
