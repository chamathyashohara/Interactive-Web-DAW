# Remote recording over the internet: the relay server

Design and reasons: `docs/adr/ADR-006-remote-recording-internet-relay.md`. Code: `packages/recording/src/node/relayServer.ts`,
`relayUdp.ts`, `relayTunnel.ts`, `relayMain.ts`, `relayCheck.ts`; frame format `packages/recording/src/tunnelFrame.ts`; DAW side
`apps/desktop/src/main/recording/liveRecording.ts` and the panel `RecordingPanel.tsx`.

**Status (4 Dec 2026):** complete on one PC. In the DAW: Remote recording → *Where is the other person?* → **Somewhere else (through a
server)**. Tested: `apps/desktop/e2e/recording-relay.mjs` (relay program + two real DAW windows, 25/25), service and unit tests.
**5 Dec 2026:** relay running on an Azure VM (India South Central, systemd service `rr-relay`); `relay:check` from a home PC in Sri Lanka:
TCP 10/10 and UDP 100/100 (0 % loss), round trip median ≈ 182 ms. **The two-PC, two-network session (T-22) is still to be done** (section 3).

## 1. Try it on one PC

```bash
npm run relay -w @daw/recording                         # TCP and UDP 52100 (PowerShell: $env:PORT=52190 before it for another port)
npm run relay:check -w @daw/recording -- 127.0.0.1:52100 # checks TCP and UDP through it
```

## 2. Put it on a server (needed for two different networks)

The relay must run on a machine with a **public address** both PCs can reach. A home PC only works if the provider gives it a real public
IP and the router forwards both ports; many home and mobile connections share addresses (CGNAT), so use a small VPS.

### 2.1 Create the virtual machine

**Azure for Students** (sign in with the university e-mail; no credit card for the student offer) or **Oracle Cloud Always Free** both work.

| Setting | Value |
|---|---|
| Image | Ubuntu Server 24.04 LTS |
| Size | the smallest (Azure B1s / Oracle VM.Standard.E2.1.Micro): the relay uses little CPU |
| Region | close to both PCs, for example Central India, South India or Southeast Asia (Singapore) |
| Login | SSH public key: paste the contents of `%USERPROFILE%\.ssh\rr_relay_ed25519.pub` |
| Public IP | yes; on Azure set it to **Static** so it does not change after a stop |

**Or with the Azure CLI** (what was used for the step-6 server; `winget install Microsoft.AzureCLI`, then `az login --use-device-code`).
*Azure for Students* only allows a few regions (`az policy assignment list` shows them; on the SLIIT subscription in Dec 2026:
indiasouthcentral, eastasia, malaysiawest, indonesiacentral, southafricanorth): **indiasouthcentral** is the closest one offering B2ats_v2.

```bash
az group create -n rr-relay -l indiasouthcentral
az vm create -g rr-relay -n rr-relay -l indiasouthcentral --image Canonical:ubuntu-24_04-lts:server:latest --size Standard_B2ats_v2 \
  --admin-username azureuser --ssh-key-values ~/.ssh/rr_relay_ed25519.pub --public-ip-sku Standard --public-ip-address-allocation static \
  --storage-sku Premium_LRS --os-disk-size-gb 64 --nsg-rule SSH
az network nsg rule create -g rr-relay --nsg-name rr-relayNSG -n rr-relay-tcp --priority 1010 --protocol Tcp --destination-port-ranges 52100 --access Allow --direction Inbound
az network nsg rule create -g rr-relay --nsg-name rr-relayNSG -n rr-relay-udp --priority 1020 --protocol Udp --destination-port-ranges 52100 --access Allow --direction Inbound
az vm deallocate -g rr-relay -n rr-relay     # when not testing (stops the cost; the static IP stays)
az vm start -g rr-relay -n rr-relay          # before a test; the service starts by itself
```

### 2.2 Open the ports in the cloud's network rules (the step most often missed)

Add **two** inbound rules, from any source:

| Rule | Port | Protocol | Carries |
|---|---|---|---|
| rr-relay-tcp | 52100 | **TCP** | rooms, control, take copy, backing track |
| rr-relay-udp | 52100 | **UDP** | talkback |

- **Azure:** VM → Networking → *Add inbound port rule* (twice: protocol TCP, then UDP).
- **Oracle:** VCN → Security List → *Add Ingress Rules* (TCP and UDP). Oracle's Ubuntu image also blocks ports inside the VM, see 2.3.

### 2.3 Install and start the relay (on the server, over SSH)

```bash
ssh -i ~/.ssh/rr_relay_ed25519 <user>@<server-ip>      # Azure user: azureuser; Oracle user: ubuntu

# a 1 GiB VM needs swap for npm install
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile && echo "/swapfile none swap sw 0 0" | sudo tee -a /etc/fstab
sudo apt-get update && sudo apt-get install -y git curl
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
git clone --branch feature/recording-relay https://github.com/chamathyashohara/Interactive-Web-DAW.git
cd Interactive-Web-DAW && ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install --ignore-scripts   # the server needs no Electron or native builds
cd packages/recording && npx esbuild src/node/relayMain.ts --bundle --platform=node --format=esm --outfile=dist/relay.mjs --external:ws

# Oracle only (its image has its own iptables rules):
sudo iptables -I INPUT 6 -p tcp --dport 52100 -j ACCEPT && sudo iptables -I INPUT 6 -p udp --dport 52100 -j ACCEPT && sudo netfilter-persistent save

# run it as a service: starts at boot, restarts if it stops
sudo tee /etc/systemd/system/rr-relay.service > /dev/null <<EOF
[Unit]
Description=Remote recording relay (Component 4, ADR-006)
After=network-online.target
[Service]
User=$USER
WorkingDirectory=$HOME/Interactive-Web-DAW/packages/recording
Environment=PORT=52100
ExecStart=/usr/bin/node dist/relay.mjs
Restart=on-failure
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now rr-relay
systemctl status rr-relay --no-pager        # should say: active (running), and print the TCP and UDP ports
journalctl -u rr-relay -f                   # its log: one line a minute when something changes (never audio, codes or tickets)
```

To update it later: `cd ~/Interactive-Web-DAW && git pull`, rebuild `dist/relay.mjs` as above, `sudo systemctl restart rr-relay`.

### 2.4 Check it from each PC (before any session)

```bash
npm run relay:check -w @daw/recording -- <server-ip>:52100
```

It opens a test room, sends 10 frames over TCP and 100 talkback-sized packets over UDP through the relay and back, and prints PASS/FAIL,
the round-trip times, jitter and loss. **TCP PASS but UDP FAIL** = the UDP rule is missing (cloud rules or, on Oracle, iptables) or that
network blocks UDP: recording and the take copy would still work, talkback would not. Save the output: it is evidence for the test log.

## 3. Step 6: the two-network test (test T-22)

1. **PC-P (Producer)** on one network (for example home broadband), **PC-R (Singer)** on another (for example a phone hotspot). Both run the
   DAW built from `feature/recording-relay` (`npm install`, `npm run build -w apps/desktop`, then `node_modules/electron/dist/electron.exe apps/desktop`).
2. On **both** PCs: `npm run relay:check -w @daw/recording -- <server-ip>:52100`, save the output.
3. PC-P: Remote recording → microphone on → *I'm the Producer* → *Somewhere else (through a server)* → server `<server-ip>:52100` →
   Create session. Tell the Singer the server, the port and the pairing code.
4. PC-R: microphone on → *I'm the Singer* → *Somewhere else (through a server)* → server, port, code → Join.
5. Consent on both, talkback on both (headphones), **3 takes of 60 s** counting 1–20 in turn, verified copy each time; then one take with
   *The singer sings over my song* (backing track through the relay).
6. Evidence (into `components/remote-recording/docs/testing/evidence/<date>/T-22/`): screenshots of both panels, the check outputs,
   `journalctl -u rr-relay --since today` from the server, the WAVs and the session logs, the build commit, both networks' types, and the
   test log sheet signed by both people.

## 4. Security (honest limits, ADR-006)

- `ws://` is **not encrypted**. For TLS put the relay's TCP port behind a reverse proxy that serves `wss://` (for example Caddy); even then
  the relay itself can read the traffic, so it is not end-to-end encryption. Talkback UDP is not encrypted (as on the LAN).
- The relay never learns the pairing code (rooms are named by its SHA-256), and the code is still checked end to end by the DAW. Wrong codes
  are limited per IP address; rooms nobody joins expire after 10 minutes; talkback needs a valid, current ticket.
- Run your own relay only for tests and the research runs; stop the VM (`sudo systemctl stop rr-relay`, or stop it in the portal) when not needed.
