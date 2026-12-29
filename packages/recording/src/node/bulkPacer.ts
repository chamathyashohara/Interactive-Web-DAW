/**
 * Delay-based pacing for the relay tunnel's bulk channels (take copy, backing track). Found in test T-22b (29 Dec 2026): on a phone
 * hotspot the take copy filled the uplink queue, the relay connection's round trip grew from about 0.23 s to 4.7 s, control messages and
 * heartbeats waited behind the copy, talkback lost about 28 % of its packets, and the next copy stalled and failed.
 *
 * The pacer follows the idea of LEDBAT (RFC 6817), simplified: the tunnel measures the round trip to the relay (WebSocket ping/pong) and
 * keeps the lowest recent value as the base. Round trip minus base = how much WE are queueing on the way to the relay. Above the target the
 * bulk rate is cut; well below it the rate grows (doubling at first, then 10 % per measurement). Control frames and talkback are never
 * paced; only bulk data waits, so the queue in front of them stays short.
 *
 * Pure logic: no timers, no sockets; the tunnel calls onRtt() for each measurement and take() before sending each bulk frame.
 */

export interface BulkPacerOptions {
  /** queueing delay we accept on the way to the relay, ms (default 100) */
  targetMs?: number;
  /** bytes per second: start, floor, ceiling (defaults 256 KiB/s, 32 KiB/s, 8 MiB/s) */
  startRate?: number;
  minRate?: number;
  maxRate?: number;
  /** how many recent measurements the base round trip is the minimum of (default 120: about a minute at 2 a second) */
  baseWindow?: number;
  /**
   * how many recent measurements the CURRENT round trip is the minimum of (default 4: about 2 s). A single delay spike on a mobile link
   * is not our queue; a queue we built shows in every sample. LEDBAT filters its current delay the same way (RFC 6817, 3.4.2).
   */
  currentWindow?: number;
}

export interface PacerState {
  rate: number; // bytes per second allowed for bulk data now
  rttMs: number; // last round trip to the relay
  baseRttMs: number; // lowest recent round trip (the path without our queue)
  queueDelayMs: number; // filtered current round trip (min of the last few) - baseRttMs
  slowStart: boolean;
  decreases: number; // how many times the rate was cut
}

export class BulkPacer {
  private readonly target: number;
  private readonly min: number;
  private readonly max: number;
  private readonly window: number;
  private readonly curWindow: number;
  private readonly start: number;
  private rate: number;
  private rtts: number[] = [];
  private lastRtt = 0;
  private slowStart = true;
  private decreases = 0;
  private sinceCut = Number.MAX_SAFE_INTEGER; // measurements since the last cut
  private tokens = 0;
  private lastFill: number | null = null;

  constructor(o: BulkPacerOptions = {}) {
    this.target = o.targetMs ?? 100;
    this.min = o.minRate ?? 32 << 10;
    this.max = o.maxRate ?? 8 << 20;
    this.window = o.baseWindow ?? 120;
    this.curWindow = Math.max(1, o.currentWindow ?? 4);
    this.start = Math.min(this.max, Math.max(this.min, o.startRate ?? 256 << 10));
    this.rate = this.start;
  }

  /**
   * One round-trip measurement to the relay, in ms. `active` = bulk data is being sent now. Only then can a rise in the round trip be
   * our own queue, so only then is the rate changed (T-22b: on a hotspot the round trip swings by itself; reacting while idle cut the
   * rate 200 times before any copy began). Idle measurements still keep the base up to date.
   */
  onRtt(rttMs: number, active = true): void {
    if (!Number.isFinite(rttMs) || rttMs < 0) return;
    this.lastRtt = rttMs;
    this.rtts.push(rttMs);
    if (this.rtts.length > this.window) this.rtts.shift();
    this.sinceCut++;
    if (!active) return;
    const queueDelay = this.current() - this.base();
    if (queueDelay > this.target) {
      // At most one cut per current-window of samples: the samples just after a cut still show the queue we had before it.
      if (this.sinceCut < this.curWindow && !this.slowStart) return;
      this.rate = Math.max(this.min, this.rate * 0.7);
      this.slowStart = false;
      this.decreases++;
      this.sinceCut = 0;
    } else if (queueDelay < this.target / 2) {
      this.rate = Math.min(this.max, this.slowStart ? this.rate * 2 : this.rate * 1.1);
    }
  }

  /** Bulk data starts again after a pause: begin with slow start from at least the start rate (like TCP after idle, RFC 5681 4.1). */
  restartAfterIdle(): void {
    this.rate = Math.max(this.rate, this.start);
    this.slowStart = true;
    this.tokens = 0;
    this.lastFill = null;
  }

  /**
   * May `bytes` of bulk data go now? Uses a token bucket filled at the current rate; a burst of at most 50 ms of data (and at least one
   * frame) is allowed, so the pacer never adds more than that to the queue at once.
   */
  take(bytes: number, nowMs: number): boolean {
    if (this.lastFill === null) this.lastFill = nowMs;
    const burst = Math.max(bytes, this.rate * 0.05);
    this.tokens = Math.min(burst, this.tokens + ((nowMs - this.lastFill) / 1000) * this.rate);
    this.lastFill = nowMs;
    if (this.tokens < bytes) return false;
    this.tokens -= bytes;
    return true;
  }

  state(): PacerState {
    const base = this.base();
    return { rate: this.rate, rttMs: this.lastRtt, baseRttMs: base, queueDelayMs: this.rtts.length ? this.current() - base : 0, slowStart: this.slowStart, decreases: this.decreases };
  }

  private base(): number {
    return this.rtts.length ? Math.min(...this.rtts) : 0;
  }

  private current(): number {
    return this.rtts.length ? Math.min(...this.rtts.slice(-this.curWindow)) : 0;
  }
}
