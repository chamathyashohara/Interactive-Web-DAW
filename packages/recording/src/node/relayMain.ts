/**
 * Starts the relay server as a program (ADR-006), for a public machine such as a small VPS.
 *
 *   npm run relay -w @daw/recording
 *
 * Settings (environment variables):
 *   PORT      TCP port for the WebSocket side            default 52100
 *   UDP_PORT  UDP port for talkback                       default: the same number as PORT
 *   HOST      address to listen on                        default: all addresses (a relay must be reachable)
 *
 * Open BOTH the TCP and the UDP port in the server's firewall. See docs/recording-relay.md.
 */
import { startRelayServer, type RelayStats } from "./relayServer";

const port = Number(process.env.PORT ?? 52100);
const udpPort = process.env.UDP_PORT ? Number(process.env.UDP_PORT) : undefined;
const host = process.env.HOST || undefined;

if (!Number.isInteger(port) || port < 1 || port > 65535 || (udpPort !== undefined && (!Number.isInteger(udpPort) || udpPort < 1 || udpPort > 65535))) {
  console.error("PORT and UDP_PORT must be whole numbers from 1 to 65535");
  process.exit(1);
}

let server;
try {
  server = await startRelayServer({ port, udpPort, host });
} catch (e) {
  console.error(`could not start the relay: ${(e as Error).message}`);
  console.error("(is another program already using the port? try another PORT)");
  process.exit(1);
}

console.log(`Remote-recording relay running`);
console.log(`  rooms and tunnel frames : TCP ${server.port}`);
console.log(`  talkback                : UDP ${server.udpPort}`);
console.log(`  open BOTH ports in the firewall; in the DAW use  <this server's address>:${server.port}`);
console.log(`  press Ctrl+C to stop`);

// One line per minute, only when something changed: enough to see that it is used, without logging any audio or codes.
let last = "";
const timer = setInterval(() => {
  const s: RelayStats = server.stats();
  const line = `rooms ${s.rooms} | tickets ${s.tickets} | frames fwd ${s.framesForwarded} dropped ${s.framesDropped} | ` +
    `talkback fwd ${s.udpForwarded} keep-alive ${s.udpKeepAlives} dropped ${s.udpDropped} | refused joins ${s.refusedJoins}`;
  if (line !== last) console.log(`${new Date().toISOString()}  ${line}`);
  last = line;
}, 60_000);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    clearInterval(timer);
    console.log("stopping the relay...");
    void server.close().then(() => process.exit(0));
  });
}
