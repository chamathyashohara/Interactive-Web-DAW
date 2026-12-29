import { describe, expect, it } from "vitest";
import { BulkPacer } from "../src/node/bulkPacer";

describe("bulk pacer (delay-based, found in T-22b)", () => {
  it("starts in slow start and doubles while there is no queue", () => {
    const p = new BulkPacer({ startRate: 100_000, maxRate: 10_000_000 });
    p.onRtt(200);
    p.onRtt(205);
    p.onRtt(210);
    expect(p.state().slowStart).toBe(true);
    expect(p.state().rate).toBe(800_000);
  });

  it("cuts the rate when our own queue pushes the round trip above base + target (the hotspot case)", () => {
    const p = new BulkPacer({ startRate: 400_000, targetMs: 100, currentWindow: 1 });
    p.onRtt(230); // base: the path without our queue
    const before = p.state().rate;
    p.onRtt(4746); // the round trip seen in T-22b while the copy filled the uplink
    const s = p.state();
    expect(s.rate).toBeCloseTo(before * 0.7, 0);
    expect(s.slowStart).toBe(false);
    expect(s.decreases).toBe(1);
    expect(s.baseRttMs).toBe(230);
    expect(s.queueDelayMs).toBe(4516);
  });

  it("keeps cutting while the queue stays, but never below the floor (the copy keeps moving)", () => {
    const p = new BulkPacer({ startRate: 1_000_000, minRate: 16_384, currentWindow: 1 });
    p.onRtt(200);
    for (let i = 0; i < 50; i++) p.onRtt(3000);
    expect(p.state().rate).toBe(16_384);
  });

  it("after a cut, grows by 10 % per measurement once the queue has drained", () => {
    const p = new BulkPacer({ startRate: 100_000, currentWindow: 1 });
    p.onRtt(200);
    p.onRtt(1000); // cut: 140 000 after the first doubling to 200 000
    const r = p.state().rate;
    p.onRtt(210); // queue gone
    expect(p.state().rate).toBeCloseTo(r * 1.1, 0);
  });

  it("holds the rate in the band between target/2 and target", () => {
    const p = new BulkPacer({ startRate: 100_000, targetMs: 100, currentWindow: 1 });
    p.onRtt(200);
    const r = p.state().rate;
    p.onRtt(275); // 75 ms of queue: neither cut nor grow
    expect(p.state().rate).toBe(r);
  });

  it("the base forgets old values, so a route change does not leave it too low forever", () => {
    const p = new BulkPacer({ baseWindow: 3, currentWindow: 1 });
    p.onRtt(50);
    p.onRtt(300);
    p.onRtt(300);
    p.onRtt(300); // 50 has left the window
    expect(p.state().baseRttMs).toBe(300);
  });

  it("while no copy is running, round-trip swings change nothing (only the base is kept up to date)", () => {
    const p = new BulkPacer({ startRate: 100_000 });
    p.onRtt(120, false);
    for (const r of [900, 2000, 10_000, 350, 125]) p.onRtt(r, false); // the hotspot stall seen in T-22b, with no copy running
    const s = p.state();
    expect(s.rate).toBe(100_000);
    expect(s.decreases).toBe(0);
    expect(s.slowStart).toBe(true);
    expect(s.baseRttMs).toBe(120);
  });

  it("a copy after a pause starts with slow start again, from at least the start rate", () => {
    const p = new BulkPacer({ startRate: 100_000, minRate: 16_384, currentWindow: 1 });
    p.onRtt(200);
    for (let i = 0; i < 20; i++) p.onRtt(3000); // the last copy ended on a bad link: floor
    expect(p.state().rate).toBe(16_384);
    p.restartAfterIdle();
    expect(p.state().rate).toBe(100_000);
    expect(p.state().slowStart).toBe(true);
    p.onRtt(205);
    expect(p.state().rate).toBe(200_000);
  });

  it("a single delay spike on the mobile link is not our queue: no cut (current round trip = min of the last 4)", () => {
    const p = new BulkPacer({ startRate: 100_000 });
    for (const r of [111, 157, 140, 895, 150, 288, 146]) p.onRtt(r); // T-22b relay round trips during a copy: spikes between normal values
    expect(p.state().decreases).toBe(0);
    expect(p.state().rate).toBeGreaterThan(100_000);
  });

  it("a queue we built shows in every sample: it is cut, but at most once per 4 measurements", () => {
    const p = new BulkPacer({ startRate: 1_000_000 });
    p.onRtt(120);
    for (let i = 0; i < 8; i++) p.onRtt(600); // a sustained queue of about 480 ms
    const s = p.state();
    expect(s.decreases).toBe(2); // 8 samples after the first: cut at the 4th, then once more 4 samples later
    expect(s.queueDelayMs).toBe(480);
  });

  it("the default floor is 32 KiB/s, so a copy keeps moving on a busy hotspot", () => {
    const p = new BulkPacer({ currentWindow: 1 });
    p.onRtt(100);
    for (let i = 0; i < 100; i++) p.onRtt(5000);
    expect(p.state().rate).toBe(32 << 10);
  });

  it("ignores impossible measurements", () => {
    const p = new BulkPacer({ startRate: 100_000 });
    p.onRtt(Number.NaN);
    p.onRtt(-5);
    expect(p.state().rate).toBe(100_000);
    expect(p.state().rttMs).toBe(0);
  });

  it("token bucket: lets data through at the rate, with at most a 50 ms burst", () => {
    const p = new BulkPacer({ startRate: 100_000 }); // 100 kB/s: 5 000 bytes per 50 ms
    expect(p.take(4_000, 0)).toBe(false); // empty bucket at first
    expect(p.take(4_000, 40)).toBe(true); // 40 ms -> 4 000 tokens
    expect(p.take(4_000, 40)).toBe(false);
    expect(p.take(16_384, 10_000)).toBe(true); // a frame bigger than the burst still goes once the bucket is full
    let sent = 0;
    for (let t = 10_000; t <= 11_000; t += 10) if (p.take(1_000, t)) sent += 1_000;
    expect(sent).toBeGreaterThanOrEqual(95_000); // about one second's worth
    expect(sent).toBeLessThanOrEqual(106_000);
  });
});
