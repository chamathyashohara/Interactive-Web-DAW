import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { wav } from "@daw/recording";
import { type RelayServer, startRelayServer } from "@daw/recording/node";
import { LiveRecordingService, listInterfaces, type LiveState } from "./liveRecording";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let nextPort = 33000 + Math.floor(Math.random() * 20000);

const services: LiveRecordingService[] = [];
const feeders: ReturnType<typeof setInterval>[] = [];
const dirs: string[] = [];
afterEach(async () => {
  feeders.splice(0).forEach(clearInterval);
  await Promise.all(services.splice(0).map((s) => s.shutdown()));
  await sleep(100);
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function until(cond: () => boolean, ms = 10000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(15);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A service whose microphone is a generated tone, streamed in 10 ms blocks like the window does. */
function makeService(label: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `rr-svc-${label}-`));
  dirs.push(root);
  const states: LiveState[] = [];
  const toRenderer: [string, unknown][] = [];
  const svc = new LiveRecordingService({
    recordingsRoot: path.join(root, "takes"),
    logFile: path.join(root, "log.jsonl"),
    backingDir: path.join(root, "backing"),
    appVersion: "test",
    onState: (s) => states.push(s),
    toRenderer: (c, p) => toRenderer.push([c, p]),
  });
  svc.start();
  services.push(svc);
  svc.captureState({ open: true, deviceName: `${label} mic`, sampleRate: 48000, channels: 1 });
  let frame = 0;
  const t0 = Date.now();
  feeders.push(
    setInterval(() => {
      // keep the frame counter locked to real time even if a timer tick is late
      const due = Math.floor(((Date.now() - t0) / 1000) * 48000 / 480) * 480;
      while (frame < due) {
        const s = new Float32Array(480);
        for (let i = 0; i < 480; i++) s[i] = 0.3 * Math.sin((2 * Math.PI * 440 * (frame + i)) / 48000);
        svc.capture(frame, s);
        frame += 480;
      }
    }, 5),
  );
  return { svc, root, states, toRenderer, last: () => svc.state() };
}

describe("LiveRecordingService", () => {
  it("lists a loopback address so a session can be tried on one PC", () => {
    expect(listInterfaces().some((i) => i.address === "127.0.0.1")).toBe(true);
    expect(listInterfaces().some((i) => i.address.startsWith("169.254."))).toBe(false);
  });

  it("runs a whole session: join, consent, take, stop, and a verified copy of the singer's take", async () => {
    const producer = makeService("producer");
    const singer = makeService("singer");
    const port = (nextPort += 5);

    expect((await producer.svc.createSession({ bind: "127.0.0.1", port, name: "Prod" })).ok).toBe(true);
    const code = producer.last().snapshot!.pairingCode;
    expect(code).toMatch(/^\d{6}$/);
    expect((await singer.svc.join({ host: "127.0.0.1", port, code, name: "Singer" })).ok).toBe(true);
    await until(() => producer.last().snapshot?.link === 4 && singer.last().snapshot?.link === 4, 8000, "connected");

    // nobody can record before consent
    expect(producer.svc.record()).toMatch(/not ready/);
    producer.svc.setConsent(true);
    singer.svc.setConsent(true);
    singer.svc.setDeliveryConsent(true);
    await until(() => producer.last().snapshot?.session === 1 && singer.last().snapshot?.session === 1, 12000, "both ready");

    // talkback: the live socket opens when the link is up, and Opus packets cross it (the encoder is in the window, so send a stand-in packet)
    producer.svc.setTalkback(true, true);
    singer.svc.setTalkback(true, true);
    await until(() => producer.last().media?.peerKnown === true && singer.last().media?.running === true, 8000, "media endpoints");
    singer.svc.liveSend(new Uint8Array([1, 2, 3, 4]), 0, false);
    await until(() => producer.toRenderer.some(([c]) => c === "live:audio"), 4000, "audio at the producer's window");
    const pkt = producer.toRenderer.find(([c]) => c === "live:audio")![1] as { payload: Uint8Array; seq: number };
    expect([...pkt.payload]).toEqual([1, 2, 3, 4]);

    expect(producer.svc.record()).toBe("");
    await until(() => producer.last().snapshot?.session === 4 && singer.last().snapshot?.session === 4, 10000, "recording");
    await sleep(1200);
    expect(producer.svc.stop()).toBe("");
    await until(() => producer.last().snapshot?.session === 1 && singer.last().snapshot?.take.localFinalised === true, 10000, "take finished");

    // both PCs wrote their own float WAV, sample-exact in length bookkeeping
    const mine = producer.last().takes.find((t) => t.kind === "mine")!;
    expect(mine.ready).toBe(true);
    const buf = fs.readFileSync(mine.file);
    const info = wav.inspectWav(new Uint8Array(buf.subarray(0, 4096)), buf.length);
    expect(info.ok).toBe(true);
    expect(info.frames / 48000).toBeGreaterThan(1.0);
    const snap = producer.last().snapshot!;
    expect(snap.take.hasStartOffset).toBe(true);
    expect(Math.abs(snap.take.startOffsetMs)).toBeLessThan(100);
    expect(snap.take.peerFinalised).toBe(true);

    // auto-transfer: the producer asks for a copy and verifies it
    await until(() => producer.last().takes.some((t) => t.kind === "singer-copy"), 15000, "verified copy of the singer's take");
    const copy = producer.last().takes.find((t) => t.kind === "singer-copy")!;
    const singersOriginal = singer.last().takes.find((t) => t.kind === "mine")!.file;
    expect(fs.readFileSync(copy.file).equals(fs.readFileSync(singersOriginal))).toBe(true);
    expect(copy.file).toContain("from_performer");
    expect(path.dirname(singersOriginal)).not.toBe(path.dirname(copy.file));
  }, 60000);

  it("refuses to record when the microphone is off", async () => {
    const producer = makeService("producer");
    const singer = makeService("singer");
    singer.svc.captureState({ open: false });
    const port = (nextPort += 5);
    await producer.svc.createSession({ bind: "127.0.0.1", port });
    const code = producer.last().snapshot!.pairingCode;
    await singer.svc.join({ host: "127.0.0.1", port, code });
    await until(() => producer.last().snapshot?.link === 4, 8000, "connected");
    producer.svc.setConsent(true);
    singer.svc.setConsent(true);
    await sleep(800);
    const err = producer.svc.record();
    expect(err).toMatch(/performer not ready/);
    expect(producer.last().snapshot!.peerReasons).toContain("microphone is not on");
  }, 30000);

  it("leaving ends the session for both and closes the talkback socket", async () => {
    const producer = makeService("producer");
    const singer = makeService("singer");
    const port = (nextPort += 5);
    await producer.svc.createSession({ bind: "127.0.0.1", port });
    await singer.svc.join({ host: "127.0.0.1", port, code: producer.last().snapshot!.pairingCode });
    await until(() => singer.last().snapshot?.link === 4, 8000, "connected");
    await singer.svc.leave();
    expect(singer.last().role).toBeNull();
    await until(() => producer.last().snapshot?.peerName === "" || producer.last().snapshot?.link !== 4, 8000, "producer notices");
  }, 30000);
});

// Internet mode (ADR-006): the same session, but the two services never connect to each other; both connect OUT to a relay server.
describe("LiveRecordingService through a relay server (internet mode)", () => {
  const relays: RelayServer[] = [];
  afterEach(async () => {
    await Promise.all(relays.splice(0).map((r) => r.close()));
  });

  it("runs a whole session through the relay: join by code, talkback over UDP, take, verified copy", async () => {
    const relay = await startRelayServer({ port: 0, host: "127.0.0.1", udpPort: 0 });
    relays.push(relay);
    const server = `127.0.0.1:${relay.port}`;
    const producer = makeService("producer");
    const singer = makeService("singer");
    const port = (nextPort += 5);

    // The Producer's session listens on this PC only; its tunnel opens the room on the relay.
    expect((await producer.svc.createSession({ bind: "192.0.2.1", port, name: "Prod", relay: server })).ok).toBe(true);
    expect(producer.last().snapshot!.bindAddress).toBe("127.0.0.1");
    expect(producer.last().relay).toMatchObject({ server, state: "ready", peer: false });
    const code = producer.last().snapshot!.pairingCode;

    // The Singer types only the server and the code: no Producer address.
    expect((await singer.svc.join({ host: "", port, code, name: "Singer", relay: server })).ok).toBe(true);
    await until(() => producer.last().snapshot?.link === 4 && singer.last().snapshot?.link === 4, 10000, "connected through the relay");
    await until(() => producer.last().relay.peer, 4000, "producer sees the singer in the room");
    expect(relay.stats().rooms).toBe(1);

    producer.svc.setConsent(true);
    singer.svc.setConsent(true);
    singer.svc.setDeliveryConsent(true);
    await until(() => producer.last().snapshot?.session === 1 && singer.last().snapshot?.session === 1, 15000, "both ready (clock measured through the relay)");

    // Talkback travels as real UDP through the relay's UDP port, both ways.
    producer.svc.setTalkback(true, true);
    singer.svc.setTalkback(true, true);
    await until(() => producer.last().media?.peerKnown === true && singer.last().media?.running === true, 10000, "media endpoints");
    singer.svc.liveSend(new Uint8Array([1, 2, 3, 4]), 0, false);
    await until(() => producer.toRenderer.some(([c]) => c === "live:audio"), 6000, "singer's talkback at the producer");
    expect([...(producer.toRenderer.find(([c]) => c === "live:audio")![1] as { payload: Uint8Array }).payload]).toEqual([1, 2, 3, 4]);
    producer.svc.liveSend(new Uint8Array([9, 8, 7]), 0, false);
    await until(() => singer.toRenderer.some(([c]) => c === "live:audio"), 6000, "producer's talkback at the singer");
    expect(relay.stats().udpForwarded).toBeGreaterThanOrEqual(2);
    expect(singer.last().relay.talkbackIn).toBeGreaterThan(0);

    // A coordinated take: each PC records its own microphone; the network only carries the schedule.
    expect(producer.svc.record()).toBe("");
    await until(() => producer.last().snapshot?.session === 4 && singer.last().snapshot?.session === 4, 12000, "recording");
    await sleep(1200);
    expect(producer.svc.stop()).toBe("");
    await until(() => producer.last().snapshot?.session === 1 && singer.last().snapshot?.take.localFinalised === true, 12000, "take finished");
    const mine = producer.last().takes.find((t) => t.kind === "mine")!;
    const buf = fs.readFileSync(mine.file);
    expect(wav.inspectWav(new Uint8Array(buf.subarray(0, 4096)), buf.length).ok).toBe(true);
    expect(producer.last().snapshot!.take.peerFinalised).toBe(true);

    // The verified copy of the Singer's take crosses the relay on the take-copy channel, byte for byte.
    await until(() => producer.last().takes.some((t) => t.kind === "singer-copy"), 20000, "verified copy through the relay");
    const copy = producer.last().takes.find((t) => t.kind === "singer-copy")!;
    const original = singer.last().takes.find((t) => t.kind === "mine")!.file;
    expect(fs.readFileSync(copy.file).equals(fs.readFileSync(original))).toBe(true);

    // Leaving closes the tunnel and the room.
    await singer.svc.leave();
    await producer.svc.leave();
    expect(producer.last().relay.state).toBe("off");
    await until(() => relay.stats().rooms === 0, 4000, "room closed on the relay");
  }, 90000);

  it("explains a wrong code and an unreachable server in words", async () => {
    const relay = await startRelayServer({ port: 0, host: "127.0.0.1", udpPort: 0 });
    relays.push(relay);
    const singer = makeService("singer");
    const port = (nextPort += 5);
    const wrong = await singer.svc.join({ host: "", port, code: "123456", relay: `127.0.0.1:${relay.port}` });
    expect(wrong.ok).toBe(false);
    expect(wrong.reason).toMatch(/No session with this code/);
    expect(singer.last().relay.state).toBe("off");

    const closed = relay.port;
    await relay.close();
    relays.splice(0);
    const gone = await singer.svc.join({ host: "", port, code: "123456", relay: `127.0.0.1:${closed}` });
    expect(gone.ok).toBe(false);
    expect(gone.reason).toMatch(/server cannot be reached/i);
  }, 30000);
});
