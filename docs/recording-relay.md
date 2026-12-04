# Remote recording over the internet: the relay server

Design and reasons: `docs/adr/ADR-006-remote-recording-internet-relay.md`. Code: `packages/recording/src/node/relayServer.ts`,
`relayUdp.ts`, `relayMain.ts`; frame format `packages/recording/src/tunnelFrame.ts`.

**Status (4 Dec 2026):** the relay server is complete and tested on one PC (rooms, tunnel frames, UDP tickets, talkback forwarding).
The DAW does not use it yet: the tunnels on each PC and the "Connect through a server" option come next. Not yet tested across two
real networks.

## Run it on your own PC (to try it)

```bash
npm run relay -w @daw/recording            # TCP and UDP 52100
PORT=52190 npm run relay -w @daw/recording  # another port (PowerShell: $env:PORT=52190; npm run relay -w @daw/recording)
```

It prints the two ports, then one line a minute when something changes (rooms, tickets, frames and talkback forwarded or dropped).
It never logs audio, pairing codes or tickets. Ctrl+C stops it.

## Put it on a server (for two different networks)

The relay must run on a machine with a **public address** that both PCs can reach: a small VPS (for example Oracle Cloud Always Free,
Azure for Students, AWS free tier, or a few dollars a month at DigitalOcean/Vultr). A home PC only works if the internet provider gives
it a real public IP and the router forwards both ports; many home and mobile connections share addresses (CGNAT), so a VPS is safer.

1. Install Node.js 22 or newer and git on the server.
2. `git clone https://github.com/chamathyashohara/Interactive-Web-DAW.git`, `cd Interactive-Web-DAW`,
   `git checkout feature/recording-relay`, `npm install`.
3. Open **both** ports in the server's firewall **and** in the cloud provider's network rules (security group / security list):
   TCP 52100 and **UDP** 52100. On Ubuntu: `sudo ufw allow 52100/tcp` and `sudo ufw allow 52100/udp`.
4. `npm run relay -w @daw/recording`. To keep it running after you log out: `nohup npm run relay -w @daw/recording > relay.log 2>&1 &`
   (or a systemd service / pm2).
5. Check from your own PC: `Test-NetConnection <server-ip> -Port 52100` (TCP). UDP cannot be checked this way; the DAW's talkback
   counters will show it.

If talkback does not arrive but recording, the take copy and the backing track work, the **UDP** port is the usual cause (not opened
in the cloud rules, or a network that blocks UDP).

## Security (honest limits, ADR-006)

- `ws://` is **not encrypted**. For TLS put the relay's TCP port behind a reverse proxy that serves `wss://` (for example Caddy);
  even then the relay itself can read the traffic, so it is not end-to-end encryption. Talkback UDP is not encrypted (as on the LAN).
- The relay never learns the pairing code (rooms are named by its SHA-256), and the code is still checked end to end by the DAW.
  Wrong codes are limited per IP address; rooms nobody joins expire after 10 minutes; talkback needs a valid, current ticket.
- Use your own relay for testing and the research runs; do not leave it running unattended on the public internet longer than needed.
