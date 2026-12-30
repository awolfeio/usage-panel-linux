import { ProviderId, UsageSnapshot } from './models';

const SEC = 1000;
const MIN = 60 * SEC;

/**
 * How often UsagePanel may ask each service for usage: per-service intervals with jitter,
 * exponential backoff honoring Retry-After, manual refresh cooldown, and staleness rules.
 */
export class PollingPolicy {
  /** Most a backoff may grow to (60 min). */
  static readonly MAX_BACKOFF_MS = 60 * MIN;

  /** A manual Refresh is ignored for a service polled less than this long ago (60 s). */
  static readonly MANUAL_COOLDOWN_MS = 60 * SEC;

  /** Data younger than this is never re-fetched just because a surface was shown (2 min). */
  static readonly FRESH_FOR_MS = 2 * MIN;

  /** Gap between first fetches at startup, so services aren't hit at the same instant (4 s). */
  static readonly STARTUP_STAGGER_MS = 4 * SEC;

  /** How often to re-check a local source (e.g. Antigravity) while it isn't running (15 s). */
  static readonly SOURCE_NOT_RUNNING_RETRY_MS = 15 * SEC;

  private readonly random: () => number;

  constructor(random: () => number = Math.random) {
    this.random = random;
  }

  /** Every service refreshes on the same 10-minute rhythm. */
  static intervalMs(_id: ProviderId): number {
    return 10 * MIN;
  }

  /** The next regular delay: the interval ±20% so polls don't line up. */
  nextDelayMs(id: ProviderId): number {
    return Math.round(PollingPolicy.intervalMs(id) * (0.8 + this.random() * 0.4));
  }

  /**
   * Delay after the failures-th consecutive transient failure: 2× per failure, capped at 60 min,
   * never shorter than Retry-After.
   */
  static backoffMs(id: ProviderId, failures: number, retryAfterMs: number | null = null): number {
    const clamped = Math.min(16, Math.max(1, failures));
    const exponential = PollingPolicy.intervalMs(id) * Math.pow(2, clamped);
    const delay = Math.min(exponential, PollingPolicy.MAX_BACKOFF_MS);
    return retryAfterMs !== null && retryAfterMs > delay ? retryAfterMs : delay;
  }

  static canRefreshManually(lastAttemptMs: number | null, nowMs: number): boolean {
    return lastAttemptMs === null || nowMs - lastAttemptMs >= PollingPolicy.MANUAL_COOLDOWN_MS;
  }

  /** Data older than twice its interval deserves a (quiet) warning. */
  static isStale(snapshot: UsageSnapshot, nowMs: number): boolean {
    const fetchedMs = Date.parse(snapshot.fetchedAt);
    return nowMs - fetchedMs > PollingPolicy.intervalMs(snapshot.id) * 2;
  }
}
