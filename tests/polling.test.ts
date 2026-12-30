import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConnStatus, ConnectMode, ProviderId, UsageSnapshot, WindowKind } from '../src/core/models';
import { PollingPolicy } from '../src/core/pollingPolicy';
import { PollingService } from '../src/core/pollingService';
import { IUsageProvider, UsageFetchException, WebLoginInfo } from '../src/core/providers/types';
import { createDefaultState, StateStore } from '../src/core/stateStore';

class FakeProvider implements IUsageProvider {
  readonly id: ProviderId;
  readonly displayName: string;
  readonly webLogin: WebLoginInfo = { startUrl: 'https://example.com', cookieUrl: 'https://example.com', sessionCookiePrefix: 's' };
  readonly supportsWebLogin = true;
  readonly hasLocalSignIn = false;
  isConnected = true;
  calls = 0;
  handler: () => Promise<UsageSnapshot>;

  constructor(id: ProviderId, handler: () => Promise<UsageSnapshot>) {
    this.id = id;
    this.displayName = id;
    this.handler = handler;
  }

  connect(_mode: ConnectMode): Promise<UsageSnapshot> {
    return this.fetch();
  }

  async fetch(): Promise<UsageSnapshot> {
    this.calls++;
    return this.handler();
  }

  async unlink(): Promise<void> {
    this.isConnected = false;
  }
}

const tempDirs: string[] = [];
function makeStore(): StateStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usagepanel-poll-test-'));
  tempDirs.push(dir);
  return new StateStore(path.join(dir, 'state.json'));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PollingPolicy', () => {
  it('applies jitter within ±20% of 10-minute interval', () => {
    const low = new PollingPolicy(() => 0).nextDelayMs(ProviderId.Claude);
    const high = new PollingPolicy(() => 1).nextDelayMs(ProviderId.Claude);
    expect(low).toBe(8 * 60_000);
    expect(high).toBe(12 * 60_000);
  });

  it('backs off exponentially up to 60 min and honors Retry-After', () => {
    expect(PollingPolicy.backoffMs(ProviderId.Claude, 1)).toBe(20 * 60_000);
    expect(PollingPolicy.backoffMs(ProviderId.Claude, 2)).toBe(40 * 60_000);
    expect(PollingPolicy.backoffMs(ProviderId.Claude, 3)).toBe(60 * 60_000);
    expect(PollingPolicy.backoffMs(ProviderId.Claude, 1, 90 * 60_000)).toBe(90 * 60_000);
  });

  it('enforces 60s manual cooldown and 20m staleness', () => {
    const now = 1_000_000;
    expect(PollingPolicy.canRefreshManually(null, now)).toBe(true);
    expect(PollingPolicy.canRefreshManually(now - 30_000, now)).toBe(false);
    expect(PollingPolicy.canRefreshManually(now - 60_000, now)).toBe(true);

    const fresh: UsageSnapshot = {
      id: ProviderId.Claude,
      account: 'a',
      plan: 'Pro',
      windows: [],
      status: ConnStatus.Active,
      fetchedAt: new Date(now - 19 * 60_000).toISOString(),
    };
    const stale: UsageSnapshot = { ...fresh, fetchedAt: new Date(now - 21 * 60_000).toISOString() };
    expect(PollingPolicy.isStale(fresh, now)).toBe(false);
    expect(PollingPolicy.isStale(stale, now)).toBe(true);
  });
});

describe('PollingService', () => {
  it('preserves last good numbers on transient error and backs off', async () => {
    let now = Date.parse('2026-10-23T12:00:00Z');
    const good: UsageSnapshot = {
      id: ProviderId.Claude,
      account: 'me@example.com',
      plan: 'Pro',
      windows: [{ label: '5-hour', usedPercent: 42, resetsAt: null, spendUsd: null, kind: WindowKind.FiveHour }],
      status: ConnStatus.Active,
      fetchedAt: new Date(now).toISOString(),
    };
    let shouldFail = false;
    const provider = new FakeProvider(ProviderId.Claude, async () => {
      if (shouldFail) {
        throw new UsageFetchException(ConnStatus.DataUnavailable, 'Claude is busy (429).', { transient: true });
      }
      return good;
    });

    const store = makeStore();
    const state = createDefaultState();
    const service = new PollingService([provider], store, state, new PollingPolicy(() => 0.5), () => now);

    await service.refreshNow();
    expect(service.snapshots[ProviderId.Claude]?.windows[0].usedPercent).toBe(42);

    shouldFail = true;
    now += 65_000;
    await service.refreshNow();
    expect(service.snapshots[ProviderId.Claude]?.windows[0].usedPercent).toBe(42);
    expect(service.scheduleOf(ProviderId.Claude).failures).toBe(1);
    expect(service.lastError(ProviderId.Claude)).toContain('429');

    await service.dispose();
  });

  it('retries sourceNotRunning every 15s without backoff', async () => {
    const now = Date.parse('2026-10-23T12:00:00Z');
    const provider = new FakeProvider(ProviderId.Google, async () => {
      throw new UsageFetchException(ConnStatus.DataUnavailable, 'Open Antigravity to update', {
        transient: true,
        sourceNotRunning: true,
      });
    });

    const service = new PollingService([provider], makeStore(), createDefaultState(), new PollingPolicy(() => 0.5), () => now);
    await service.refreshNow();

    expect(service.isSourceNotRunning(ProviderId.Google)).toBe(true);
    expect(service.scheduleOf(ProviderId.Google).failures).toBe(0);
    expect(service.scheduleOf(ProviderId.Google).nextDueMs).toBe(now + PollingPolicy.SOURCE_NOT_RUNNING_RETRY_MS);

    await service.dispose();
  });

  it('preserves previous Google email/plan when agy CLI returns generic label', async () => {
    let now = Date.parse('2026-10-23T12:00:00Z');
    const state = createDefaultState();
    state.snapshots[ProviderId.Google] = {
      id: ProviderId.Google,
      account: 'me@example.com',
      plan: 'AI Pro',
      windows: [],
      status: ConnStatus.Active,
      fetchedAt: new Date(now - 20 * 60_000).toISOString(),
    };
    const provider = new FakeProvider(ProviderId.Google, async () => ({
      id: ProviderId.Google,
      account: 'Google AI',
      plan: '',
      windows: [{ label: 'Gemini 5-hour', usedPercent: 10, resetsAt: null, spendUsd: null, kind: WindowKind.FiveHour }],
      status: ConnStatus.Active,
      fetchedAt: new Date(now).toISOString(),
    }));

    const service = new PollingService([provider], makeStore(), state, new PollingPolicy(() => 0.5), () => now);
    await service.refreshNow();
    expect(service.snapshots[ProviderId.Google]?.account).toBe('me@example.com');
    expect(service.snapshots[ProviderId.Google]?.plan).toBe('AI Pro');
    await service.dispose();
  });
});
