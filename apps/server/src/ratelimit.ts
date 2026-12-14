/** Fixed-window counters in memory. Enough for one process; resets on restart. */
import { HttpError } from './http.ts';

interface Window {
  count: number;
  resetAt: number;
}

export interface Limit {
  max: number;
  windowMs: number;
}

export const LIMIT = {
  prelogin: { max: 60, windowMs: 60_000 },
  loginPerIp: { max: 30, windowMs: 15 * 60_000 },
  /** Failed attempts on one account, from anywhere. */
  loginFailuresPerEmail: { max: 10, windowMs: 15 * 60_000 },
  register: { max: 10, windowMs: 60 * 60_000 },
  passwordCheck: { max: 10, windowMs: 15 * 60_000 },
} as const satisfies Record<string, Limit>;

export class RateLimiter {
  private windows = new Map<string, Window>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Counts one hit; throws 429 if the key is over its limit. */
  hit(key: string, limit: Limit): void {
    const w = this.current(key, limit);
    w.count++;
    if (w.count > limit.max) throw this.tooMany(w);
  }

  /** Throws 429 if the key is already at its limit, without counting. */
  check(key: string, limit: Limit): void {
    const w = this.windows.get(key);
    if (w && w.resetAt > this.now() && w.count >= limit.max) throw this.tooMany(w);
  }

  reset(key: string): void {
    this.windows.delete(key);
  }

  private current(key: string, limit: Limit): Window {
    const now = this.now();
    let w = this.windows.get(key);
    if (!w || w.resetAt <= now) {
      w = { count: 0, resetAt: now + limit.windowMs };
      this.windows.set(key, w);
    }
    return w;
  }

  private tooMany(w: Window): HttpError {
    const retry = Math.max(1, Math.ceil((w.resetAt - this.now()) / 1000));
    return new HttpError(
      429,
      'rate_limited',
      'too many attempts, try again later',
      {},
      { 'retry-after': String(retry) },
    );
  }

  sweep(): void {
    const now = this.now();
    for (const [key, w] of this.windows) if (w.resetAt <= now) this.windows.delete(key);
  }
}
