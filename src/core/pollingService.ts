import { EventEmitter } from 'node:events';
import { AppLog } from './log';
import { ConnStatus, ProviderId, UsageSnapshot } from './models';
import { PollingPolicy } from './pollingPolicy';
import { IUsageProvider, UsageFetchException } from './providers/types';
import { AppState, StateStore } from './stateStore';

interface Schedule {
  nextDueMs: number;
  lastAttemptMs: number | null;
  failures: number;
  lastError: string | null;
  sourceNotRunning: boolean;
}

/**
 * Refreshes each connected service on its own schedule (see PollingPolicy). A failed refresh
 * keeps the last good numbers on screen; only sign-in problems and stale data change the status.
 * Polling pauses while the PC is locked or asleep.
 */
export class PollingService extends EventEmitter {
  private static readonly TICK_MS = 5000;

  private readonly providers: readonly IUsageProvider[];
  private readonly store: StateStore;
  private readonly state: AppState;
  private readonly policy: PollingPolicy;
  private readonly nowFn: () => number;
  private readonly schedules = new Map<ProviderId, Schedule>();
  private readonly pauseReasons = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private refreshing: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(
    providers: readonly IUsageProvider[],
    store: StateStore,
    state: AppState,
    policy: PollingPolicy = new PollingPolicy(),
    nowFn: () => number = () => Date.now(),
  ) {
    super();
    this.providers = providers;
    this.store = store;
    this.state = state;
    this.policy = policy;
    this.nowFn = nowFn;
  }

  get snapshots(): Partial<Record<ProviderId, UsageSnapshot>> {
    return { ...this.state.snapshots };
  }

  get isPaused(): boolean {
    return this.pauseReasons.size > 0;
  }

  lastError(id: ProviderId): string | null {
    return this.schedules.get(id)?.lastError ?? null;
  }

  isSourceNotRunning(id: ProviderId): boolean {
    return this.schedules.get(id)?.sourceNotRunning === true;
  }

  /** For tests: the failure count and next due timestamp (ms) of a service. */
  scheduleOf(id: ProviderId): { failures: number; nextDueMs: number } {
    const s = this.scheduleFor(id);
    return { failures: s.failures, nextDueMs: s.nextDueMs };
  }

  start(): void {
    if (this.timer !== null || this.stopped) {
      return;
    }

    const now = this.nowFn();
    let stagger = 0;
    for (const provider of this.providers) {
      const last = this.state.snapshots[provider.id];
      const fresh = last !== undefined && now - Date.parse(last.fetchedAt) < PollingPolicy.intervalMs(provider.id);
      const due = fresh
        ? Date.parse(last.fetchedAt) + this.policy.nextDelayMs(provider.id)
        : now + stagger;
      this.schedules.set(provider.id, {
        nextDueMs: due,
        lastAttemptMs: null,
        failures: 0,
        lastError: null,
        sourceNotRunning: false,
      });
      if (!fresh) {
        stagger += PollingPolicy.STARTUP_STAGGER_MS;
      }
    }

    const tick = () => {
      if (this.stopped || this.isPaused) {
        return;
      }
      const nowMs = this.nowFn();
      void this.refreshWhere((p) => this.scheduleFor(p.id).nextDueMs <= nowMs);
    };

    // Run an immediate check for any due items (stagger = 0), then every 5s.
    tick();
    this.timer = setInterval(tick, PollingService.TICK_MS);
  }

  setPaused(reason: string, paused: boolean): void {
    const changed = paused
      ? !this.pauseReasons.has(reason) && (this.pauseReasons.add(reason), true)
      : this.pauseReasons.delete(reason);
    if (changed) {
      AppLog.info(`Polling ${paused ? 'paused' : 'resumed'}: ${reason}`);
    }
  }

  /**
   * Manual refresh. Skips services polled within the last minute and ones backing off after
   * a rate limit or bot check, so mashing Refresh can't get an account blocked.
   */
  refreshNow(): Promise<void> {
    const now = this.nowFn();
    return this.refreshWhere((p) => {
      const schedule = this.scheduleFor(p.id);
      return (
        (schedule.sourceNotRunning || PollingPolicy.canRefreshManually(schedule.lastAttemptMs, now)) &&
        (schedule.failures === 0 || schedule.nextDueMs <= now)
      );
    });
  }

  /**
   * When a surface is shown: refreshes services whose data is older than their interval, with
   * the same cooldown and backoff rules as a manual refresh.
   */
  refreshStale(): Promise<void> {
    const now = this.nowFn();
    const snaps = this.snapshots;
    return this.refreshWhere((p) => {
      const schedule = this.scheduleFor(p.id);
      const last = snaps[p.id];
      const stale = !last || now - Date.parse(last.fetchedAt) > PollingPolicy.intervalMs(p.id);
      return (
        stale &&
        (schedule.sourceNotRunning || PollingPolicy.canRefreshManually(schedule.lastAttemptMs, now)) &&
        (schedule.failures === 0 || schedule.nextDueMs <= now)
      );
    });
  }

  /** Stores a snapshot obtained outside the loop (e.g. from a connect test call). */
  publish(snapshot: UsageSnapshot): void {
    const now = this.nowFn();
    this.state.snapshots[snapshot.id] = snapshot;
    this.schedules.set(snapshot.id, {
      lastAttemptMs: now,
      nextDueMs: now + this.policy.nextDelayMs(snapshot.id),
      failures: 0,
      lastError: null,
      sourceNotRunning: false,
    });
    this.persist();
  }

  forget(id: ProviderId): void {
    delete this.state.snapshots[id];
    this.schedules.delete(id);
    this.persist();
  }

  async dispose(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    try {
      await this.refreshing;
    } catch {
      // ignore on shutdown
    }
  }

  private scheduleFor(id: ProviderId): Schedule {
    let s = this.schedules.get(id);
    if (!s) {
      s = {
        nextDueMs: this.nowFn(),
        lastAttemptMs: null,
        failures: 0,
        lastError: null,
        sourceNotRunning: false,
      };
      this.schedules.set(id, s);
    }
    return s;
  }

  private refreshWhere(isDue: (provider: IUsageProvider) => boolean): Promise<void> {
    // Serialize refreshes cleanly via a promise chain (equivalent to SemaphoreSlim(1, 1))
    const run = this.refreshing.then(async () => {
      if (this.stopped) {
        return;
      }
      const due = this.providers.filter((p) => p.isConnected && isDue(p));
      if (due.length === 0) {
        return;
      }
      const results = await Promise.all(due.map((p) => this.refreshOne(p)));
      if (results.some(Boolean)) {
        this.persist();
      }
    });
    this.refreshing = run.catch(() => {});
    return run;
  }

  private async refreshOne(provider: IUsageProvider): Promise<boolean> {
    const schedule = this.scheduleFor(provider.id);
    schedule.lastAttemptMs = this.nowFn();
    try {
      const snapshot = await provider.fetch();
      schedule.failures = 0;
      schedule.lastError = null;
      schedule.sourceNotRunning = false;
      schedule.nextDueMs = this.nowFn() + this.policy.nextDelayMs(provider.id);
      this.storeSnapshot(snapshot);
      return true;
    } catch (err) {
      if (err instanceof UsageFetchException && err.sourceNotRunning) {
        const hadSnapshot = this.state.snapshots[provider.id] !== undefined;
        const changed = !schedule.sourceNotRunning || schedule.lastError !== err.message || !hadSnapshot;
        schedule.failures = 0;
        schedule.lastError = err.message;
        schedule.sourceNotRunning = true;
        schedule.nextDueMs = this.nowFn() + PollingPolicy.SOURCE_NOT_RUNNING_RETRY_MS;
        if (!hadSnapshot) {
          this.storeSnapshot(this.withStatus(provider, ConnStatus.DataUnavailable));
        }
        return changed;
      }

      if (err instanceof UsageFetchException && !err.transient) {
        AppLog.info(`${provider.id} refresh failed: ${err.status} ${err.message}`);
        schedule.lastError = err.message;
        schedule.nextDueMs = this.nowFn() + this.policy.nextDelayMs(provider.id);
        this.storeSnapshot(this.withStatus(provider, err.status));
        return true;
      }

      const retryAfterMs = err instanceof UsageFetchException ? err.retryAfterMs : null;
      schedule.failures++;
      schedule.lastError =
        err instanceof UsageFetchException ? err.message : `${provider.displayName} didn't respond.`;
      const delay = PollingPolicy.backoffMs(provider.id, schedule.failures, retryAfterMs);
      schedule.nextDueMs = this.nowFn() + delay;
      const errName = err instanceof Error ? err.name : 'Error';
      const errMsg = err instanceof Error ? err.message : String(err);
      AppLog.info(
        `${provider.id} refresh failed (${errName}: ${errMsg}); retrying in ${Math.round(delay / 60000)} min`,
      );
      if (this.state.snapshots[provider.id] === undefined) {
        this.storeSnapshot(this.withStatus(provider, ConnStatus.DataUnavailable));
      }
      return true;
    }
  }

  private storeSnapshot(snapshot: UsageSnapshot): void {
    if (snapshot.id === ProviderId.Google) {
      const previous = this.state.snapshots[snapshot.id];
      if (previous) {
        const account =
          snapshot.account === 'Google AI' && previous.account.length > 0
            ? previous.account
            : snapshot.account;
        const plan =
          snapshot.plan.length === 0 && previous.plan.length > 0 ? previous.plan : snapshot.plan;
        if (account !== snapshot.account || plan !== snapshot.plan) {
          snapshot = { ...snapshot, account, plan };
        }
      }
    }
    this.state.snapshots[snapshot.id] = snapshot;
  }

  private withStatus(provider: IUsageProvider, status: ConnStatus): UsageSnapshot {
    const last = this.state.snapshots[provider.id];
    if (last) {
      return { ...last, status };
    }
    return {
      id: provider.id,
      account: provider.displayName,
      plan: '',
      windows: [],
      status,
      fetchedAt: new Date(this.nowFn()).toISOString(),
    };
  }

  private persist(): void {
    this.store.save(this.state);
    this.emit('changed');
  }
}
