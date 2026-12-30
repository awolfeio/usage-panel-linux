import { describe, expect, it } from 'vitest';
import { ProviderId, UsageWindow, WindowKind } from '../src/core/models';
import { MeterSummary } from '../src/core/rendering/meterSummary';
import { ProviderOrder } from '../src/core/rendering/providerOrder';
import { ResetDisplay, ResetPhase, TimeText } from '../src/core/rendering/resetDisplay';
import { ResetTiming, ResetUrgency } from '../src/core/rendering/resetUrgency';
import { GaugeTone, TrayGauge } from '../src/core/rendering/trayGauge';

describe('MeterSummary', () => {
  it('picks highest usage, breaking ties by first appearance', () => {
    const w1: UsageWindow = { label: '5-hour', usedPercent: 50, resetsAt: null, spendUsd: null, kind: WindowKind.FiveHour };
    const w2: UsageWindow = { label: 'Weekly', usedPercent: 50, resetsAt: null, spendUsd: null, kind: WindowKind.Weekly };
    expect(MeterSummary.mostConstrained([w1, w2])).toBe(w1);
    expect(MeterSummary.tag(w1)).toBe('5h');
    expect(MeterSummary.tag(w2)).toBe('wk');
  });

  it('groups multi-pool windows by pool name', () => {
    const windows: UsageWindow[] = [
      { label: 'Gemini 5-hour', usedPercent: 10, resetsAt: null, spendUsd: null, kind: WindowKind.FiveHour },
      { label: 'Gemini weekly', usedPercent: 45, resetsAt: null, spendUsd: null, kind: WindowKind.Weekly },
      { label: 'Claude/GPT 5-hour', usedPercent: 70, resetsAt: null, spendUsd: null, kind: WindowKind.FiveHour },
      { label: 'Claude/GPT weekly', usedPercent: 20, resetsAt: null, spendUsd: null, kind: WindowKind.Weekly },
    ];
    const pools = MeterSummary.byPool(windows);
    expect(pools.map((p) => [p.pool, p.window.usedPercent])).toEqual([
      ['Gemini', 45],
      ['Claude/GPT', 70],
    ]);
  });
});

describe('ProviderOrder', () => {
  it('resolves saved partial order with defaults and moves visible items preserving hidden slots', () => {
    const known = [ProviderId.Claude, ProviderId.ChatGpt, ProviderId.Cursor, ProviderId.Google];
    expect(ProviderOrder.resolve([ProviderId.Cursor], known)).toEqual([
      ProviderId.Cursor,
      ProviderId.Claude,
      ProviderId.ChatGpt,
      ProviderId.Google,
    ]);

    const order = [ProviderId.Claude, ProviderId.ChatGpt, ProviderId.Cursor, ProviderId.Google];
    const visible = [ProviderId.Claude, ProviderId.Google];
    expect(ProviderOrder.move(order, visible, ProviderId.Google, 0)).toEqual([
      ProviderId.Google,
      ProviderId.Claude,
      ProviderId.ChatGpt,
      ProviderId.Cursor,
    ]);
  });
});

describe('ResetDisplay & ResetTiming', () => {
  const now = Date.parse('2026-10-23T12:00:00Z');

  it('formats upcoming, resetting, rolled-over, and not-started windows', () => {
    const upcoming: UsageWindow = {
      label: '5-hour',
      usedPercent: 40,
      resetsAt: new Date(now + 4 * 3600_000 + 12 * 60_000).toISOString(),
      spendUsd: null,
      kind: WindowKind.FiveHour,
    };
    expect(ResetDisplay.phase(upcoming, now)).toBe(ResetPhase.Upcoming);
    expect(ResetDisplay.describe(upcoming, now)).toBe('Resets in 4h 12m');

    const rolled: UsageWindow = {
      label: '5-hour',
      usedPercent: 80,
      resetsAt: new Date(now - 3 * 3600_000).toISOString(),
      spendUsd: 12.5,
      kind: WindowKind.FiveHour,
    };
    expect(ResetDisplay.phase(rolled, now)).toBe(ResetPhase.RolledOver);
    expect(ResetDisplay.effectiveWindow(rolled, now)).toMatchObject({ usedPercent: 0, spendUsd: 0 });
    expect(ResetDisplay.describe(rolled, now)).toBe('Reset 3h ago');

    const notStarted: UsageWindow = {
      label: '5-hour',
      usedPercent: 0,
      resetsAt: null,
      spendUsd: null,
      kind: WindowKind.FiveHour,
    };
    expect(ResetDisplay.describe(notStarted, now, 'Claude', false)).toBe('Starts when you next use Claude');
    expect(ResetDisplay.describe(notStarted, now, 'Claude', true)).toBe('Not started');
    expect(TimeText.ago(30_000)).toBe('just now');
  });

  it('calculates urgency thresholds by window kind', () => {
    expect(ResetTiming.urgency(WindowKind.FiveHour, 30 * 60_000)).toBe(ResetUrgency.Imminent);
    expect(ResetTiming.urgency(WindowKind.FiveHour, 80 * 60_000)).toBe(ResetUrgency.Soon);
    expect(ResetTiming.urgency(WindowKind.FiveHour, 2 * 3600_000)).toBe(ResetUrgency.Later);
    expect(ResetTiming.urgency(WindowKind.Weekly, 6 * 3600_000)).toBe(ResetUrgency.Soon);
    expect(ResetTiming.urgency(WindowKind.Monthly, 2 * 86400_000)).toBe(ResetUrgency.Soon);
  });
});

describe('TrayGauge', () => {
  it('picks tone and renders a valid PNG image buffer', () => {
    expect(TrayGauge.toneFor(null)).toBe(GaugeTone.Idle);
    expect(TrayGauge.toneFor(50)).toBe(GaugeTone.Calm);
    expect(TrayGauge.toneFor(80)).toBe(GaugeTone.Warn);
    expect(TrayGauge.toneFor(95)).toBe(GaugeTone.Alert);

    const png = TrayGauge.renderPng(24, 65, GaugeTone.Calm);
    // PNG magic header: 89 50 4E 47 0D 0A 1A 0A
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.length).toBeGreaterThan(100);
  });
});
