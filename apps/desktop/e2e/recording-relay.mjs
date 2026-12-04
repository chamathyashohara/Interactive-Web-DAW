// End-to-end check of internet mode (ADR-006): TWO real DAW windows on this PC that never connect to each other. Both connect OUT to the
// relay program (npm run relay -w @daw/recording) and the Singer types only the server, the port and the pairing code - no Producer address.
// Checks the new panel controls, talkback (real Opus over UDP through the relay's UDP port), a coordinated take and a verified copy.
//   node apps/desktop/e2e/recording-relay.mjs        (build first: npm run build -w apps/desktop)
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect, killTree, launch, makeReporter, rmDir, sleep, tmpDataDir, until } from "./lib.mjs";

const { check, finish } = makeReporter();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const A = 9341;
const B = 9342;
const dirA = tmpDataDir("daw-relay-prod-");
const dirB = tmpDataDir("daw-relay-sing-");
const takesA = path.join(dirA, "takes");
const takesB = path.join(dirB, "takes");
const procs = [];
const env = (takes) => ({ DAW_FAKE_MIC: "1", DAW_RR_WATCH_DIR: takes });
const relayPort = 40000 + Math.floor(Math.random() * 9000);
const dawPort = 52000 + Math.floor(Math.random() * 6000);
const server = `127.0.0.1:${relayPort}`;

const shotDir = process.env.RR_SHOT_DIR;
async function shot(c, name) {
  if (!shotDir) return;
  fs.mkdirSync(shotDir, { recursive: true });
  const r = await c.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(shotDir, `relay-${name}.png`), Buffer.from(r.result.data, "base64"));
}

function api(c) {
  const q = (sel) => `document.querySelector('[data-testid="${sel}"]')`;
  return {
    click: (sel) => c.evalJs(`(() => { const e = ${q(sel)}; if (!e) return false; e.click(); return true; })()`),
    exists: (sel) => c.evalJs(`!!${q(sel)}`),
    text: (sel) => c.evalJs(`${q(sel)}?.textContent ?? null`),
    disabled: (sel) => c.evalJs(`${q(sel)}?.disabled ?? null`),
    type: (sel, v) => c.evalJs(`(() => { const i = ${q(sel)}; if (!i) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, ${JSON.stringify(v)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`),
    state: () => c.evalJs(`window.daw.live.getState()`),
  };
}

/** Starts the relay as the real program and waits for its "running" line. */
async function startRelay() {
  const p = spawn("npm", ["run", "relay", "-w", "@daw/recording"], { cwd: root, shell: true, env: { ...process.env, PORT: String(relayPort), HOST: "127.0.0.1" } });
  procs.push(p);
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  const up = await until(() => /relay running/i.test(out), 30000);
  check("the relay program starts (TCP and UDP on the same port number)", !!up, out.split("\n").filter((l) => /TCP|UDP/.test(l)).join(" | ").trim());
  return p;
}

try {
  await startRelay();
  procs.push(launch(A, dirA, env(takesA)), launch(B, dirB, env(takesB)));
  const [ca, cb] = [await connect(A), await connect(B)];
  const prod = api(ca);
  const sing = api(cb);
  await sleep(1500);

  for (const [who, w] of [["producer", prod], ["singer", sing]]) {
    await w.click("rec-button");
    await until(() => w.exists("rec-popover"), 5000);
    await w.click("rec-mic-on");
    await until(async () => (await w.exists("rec-mic-name")) || (await w.exists("rec-mic-error")), 15000);
    check(`${who}: microphone opens`, await w.exists("rec-mic-name"));
  }

  // ---- the Producer chooses "Somewhere else (through a server)" ----
  await prod.click("rec-open-producer");
  await until(() => prod.exists("rec-where-relay"), 5000);
  await prod.click("rec-mode-both");
  await prod.click("rec-where-relay");
  await until(() => prod.exists("rec-server-in"), 3000);
  check("producer: in internet mode there is no network-address picker", !(await prod.exists("rec-network")));
  check("producer: Create is disabled until a server is typed", (await prod.disabled("rec-create")) === true);
  await prod.type("rec-server-in", server);
  await prod.type("rec-port-in", String(dawPort));
  await prod.click("rec-create");
  const code = await until(async () => {
    const t = await prod.text("rec-code");
    return t && /^\d{6}$/.test(t) ? t : null;
  }, 10000);
  check("producer: the session is created and the pairing code shown", !!code, code ?? (await prod.text("rec-message")) ?? "");
  check("producer: the panel shows the SERVER to tell the singer (not 127.0.0.1)", (await prod.text("rec-server")) === server, await prod.text("rec-server"));
  check("producer: waiting for the singer on the server", !!(await until(async () => /waiting for the singer/.test((await prod.text("rec-relay")) ?? ""), 5000)), await prod.text("rec-relay"));
  await shot(ca, "producer-waiting");

  // ---- the Singer types only the server, the port and the code ----
  await sing.click("rec-open-performer");
  await until(() => sing.exists("rec-where-relay"), 5000);
  await sing.click("rec-where-relay");
  await until(() => sing.exists("rec-server-in"), 3000);
  check("singer: in internet mode there is no Producer-address box", !(await sing.exists("rec-host-in")));
  await sing.type("rec-server-in", server);
  await sing.type("rec-port-join", String(dawPort));
  await sing.type("rec-code-in", code ?? "000000");
  await sing.click("rec-join");
  const joined = await until(async () => (await sing.exists("rec-peer")) && (await prod.exists("rec-peer")), 20000);
  check("both windows show 'connected' through the relay", !!joined, (await prod.text("rec-peer")) ?? (await sing.text("rec-message")) ?? "");
  check("the connected line says 'through the server' instead of a loopback address", /through the server/.test((await prod.text("rec-peer")) ?? ""), await prod.text("rec-peer"));
  check("producer: the singer is in the room on the server", !!(await until(async () => /singer is in the room/.test((await prod.text("rec-relay")) ?? ""), 5000)), await prod.text("rec-relay"));
  check("singer: says it joined through the server", ((await sing.text("rec-session")) ?? "").includes(`through the server ${server}`), await sing.text("rec-session"));

  // ---- consent, readiness (the clock offset is measured through the relay) ----
  await prod.click("rec-consent");
  await sing.click("rec-consent");
  await sing.click("rec-delivery");
  const ready = await until(async () => /Ready/.test((await prod.text("rec-step-3-status")) ?? "") && /Ready/.test((await sing.text("rec-step-3-status")) ?? ""), 25000);
  check("both sides become Ready (clock measured through the relay)", !!ready, `${await prod.text("rec-step-3-status")} / ${await sing.text("rec-step-3-status")}`);

  // ---- talkback: real Opus over UDP through the relay's UDP port ----
  await prod.click("rec-talk");
  await sing.click("rec-talk");
  const talked = await until(async () => {
    const a = (await prod.state()).media?.audioReceived ?? 0;
    const b = (await sing.state()).media?.audioReceived ?? 0;
    return a > 20 && b > 20 ? { a, b } : null;
  }, 20000);
  check("talkback: Opus packets flow both ways through the relay", !!talked, JSON.stringify(talked));
  const rs = (await sing.state()).relay;
  check("talkback went through the tunnel as UDP (packet counters on the singer's tunnel)", rs.talkbackOut > 20 && rs.talkbackIn > 20, `${rs.talkbackOut} sent, ${rs.talkbackIn} received`);
  check("talkback: no packet was rejected as invalid", ((await prod.state()).media?.invalidTotal ?? 1) === 0 && ((await sing.state()).media?.invalidTotal ?? 1) === 0);
  await shot(ca, "producer-connected");
  await shot(cb, "singer-connected");

  // ---- a coordinated take ----
  await prod.click("rec-record");
  const recording = await until(async () => /Recording/.test((await prod.text("rec-step-3-status")) ?? "") && /Recording/.test((await sing.text("rec-step-3-status")) ?? ""), 20000);
  check("Record starts a take on both PCs", !!recording);
  await sleep(3000);
  await prod.click("rec-stop");
  const done = await until(async () => {
    const a = await prod.state();
    const b = await sing.state();
    return a.snapshot?.take.peerFinalised && a.snapshot?.take.localFinalised && b.snapshot?.take.localFinalised ? { a, b } : null;
  }, 25000);
  check("Stop ends the take on both PCs and both report finalised", !!done);
  if (done) {
    const t = done.a.snapshot.take;
    check("the start difference is estimated, with its uncertainty", t.hasStartOffset, `${t.startOffsetMs?.toFixed(3)} ms ± ${t.startOffsetUncMs?.toFixed(3)} ms`);
    const mineA = done.a.takes.find((x) => x.kind === "mine");
    const mineB = done.b.takes.find((x) => x.kind === "mine");
    check("each PC wrote its own master WAV (the recordings never crossed the network)", !!mineA && !!mineB && fs.existsSync(mineA.file) && fs.existsSync(mineB.file));
  }

  // ---- verified copy through the relay's take-copy channel ----
  const copy = await until(async () => (await prod.state()).takes.find((x) => x.kind === "singer-copy"), 30000);
  check("the producer receives a VERIFIED copy of the singer's take through the relay", !!copy, copy?.file);
  if (copy) {
    const original = (await sing.state()).takes.find((x) => x.kind === "mine").file;
    const h = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
    check("the copy is byte-identical to the singer's original", h(copy.file) === h(original));
  }

  // ---- leaving ----
  await sing.click("rec-leave");
  check("the singer can leave", !!(await until(async () => (await sing.state()).role === null, 8000)));
  await prod.click("rec-leave");
  check("the producer can leave; internet mode is off again", !!(await until(async () => (await prod.state()).relay.state === "off", 8000)));
} catch (e) {
  check("no unexpected error", false, String(e?.stack ?? e));
} finally {
  for (const p of procs) killTree(p);
  await sleep(500);
  rmDir(dirA);
  rmDir(dirB);
  finish();
}
