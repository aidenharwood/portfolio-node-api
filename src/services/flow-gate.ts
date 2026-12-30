/**
 * Holds one direction of a terminal's traffic to a steady rate, and to what the other end
 * is actually reading. Without it a visitor can make the API buffer gigabytes, by flooding
 * it with input or by not reading what a noisy command prints.
 */
export interface FlowLimits {
  /** Bytes a second, once the burst is used up */
  rate: number;
  burst: number;
}

/** How much may wait to be sent before the source is paused, and how little before it resumes. */
const MAX_BACKLOG = 256 * 1024;
const RESUME_BACKLOG = 64 * 1024;
const CHECK_INTERVAL_MS = 50;

export class FlowGate {
  private allowance: number;
  private refilledAt = Date.now();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private limits: FlowLimits,
    private source: { pause(): void; resume(): void },
    private backlog: () => number
  ) {
    this.allowance = limits.burst;
  }

  /** Call after passing data on. Pauses the source if it is getting ahead. */
  passed(bytes: number): void {
    this.refill();
    this.allowance -= bytes;
    if (this.timer || (this.allowance >= 0 && this.backlog() <= MAX_BACKLOG)) return;
    this.source.pause();
    this.timer = setInterval(() => this.check(), CHECK_INTERVAL_MS);
  }

  /** Stop limiting, for instance so that a paused socket can close. */
  open(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.source.resume();
  }

  private check(): void {
    this.refill();
    if (this.allowance >= 0 && this.backlog() <= RESUME_BACKLOG) this.open();
  }

  private refill(): void {
    const now = Date.now();
    this.allowance = Math.min(this.limits.burst, this.allowance + ((now - this.refilledAt) / 1000) * this.limits.rate);
    this.refilledAt = now;
  }
}
