import { UsageSnapshot, UsageWindow, WindowKind } from '../models';

export enum ResetPhase {
  Unknown = 'Unknown',
  Upcoming = 'Upcoming',
  Resetting = 'Resetting',
  RolledOver = 'RolledOver',
}

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

export const TimeText = {
  resetsIn(leftMs: number): string {
    if (leftMs <= 0) {
      return 'Resetting…';
    }
    if (leftMs >= DAY_MS) {
      const days = Math.floor(leftMs / DAY_MS);
      const hours = Math.floor((leftMs % DAY_MS) / HOUR_MS);
      return `Resets in ${days}d ${hours}h`;
    }
    if (leftMs >= HOUR_MS) {
      const hours = Math.floor(leftMs / HOUR_MS);
      const mins = Math.floor((leftMs % HOUR_MS) / MIN_MS);
      return `Resets in ${hours}h ${String(mins).padStart(2, '0')}m`;
    }
    const mins = Math.max(1, Math.ceil(leftMs / MIN_MS));
    return `Resets in ${mins}m`;
  },

  ago(ageMs: number): string {
    if (ageMs < MIN_MS) {
      return 'just now';
    }
    if (ageMs < HOUR_MS) {
      return `${Math.floor(ageMs / MIN_MS)}m ago`;
    }
    if (ageMs < DAY_MS) {
      return `${Math.floor(ageMs / HOUR_MS)}h ago`;
    }
    return `${Math.floor(ageMs / DAY_MS)}d ago`;
  },
};

export const ResetDisplay = {
  RESETTING_GRACE_MS: 2 * MIN_MS,

  phase(window: UsageWindow, nowMs: number): ResetPhase {
    if (!window.resetsAt) {
      return ResetPhase.Unknown;
    }
    const atMs = Date.parse(window.resetsAt);
    if (Number.isNaN(atMs)) {
      return ResetPhase.Unknown;
    }
    if (atMs > nowMs) {
      return ResetPhase.Upcoming;
    }
    if (nowMs - atMs <= ResetDisplay.RESETTING_GRACE_MS) {
      return ResetPhase.Resetting;
    }
    return ResetPhase.RolledOver;
  },

  effectiveWindow(window: UsageWindow, nowMs: number): UsageWindow {
    if (ResetDisplay.phase(window, nowMs) === ResetPhase.RolledOver) {
      return {
        ...window,
        usedPercent: 0,
        spendUsd: window.spendUsd === null ? null : 0,
      };
    }
    return window;
  },

  effectiveSnapshot(snapshot: UsageSnapshot, nowMs: number): UsageSnapshot {
    const anyRolled = snapshot.windows.some((w) => ResetDisplay.phase(w, nowMs) === ResetPhase.RolledOver);
    if (!anyRolled) {
      return snapshot;
    }
    return {
      ...snapshot,
      windows: snapshot.windows.map((w) => ResetDisplay.effectiveWindow(w, nowMs)),
    };
  },

  describe(window: UsageWindow, nowMs: number, service?: string, brief = false): string {
    const p = ResetDisplay.phase(window, nowMs);
    const atMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN;

    if (p === ResetPhase.Upcoming && !Number.isNaN(atMs)) {
      return TimeText.resetsIn(atMs - nowMs);
    }
    if (p === ResetPhase.Resetting) {
      return 'Resetting…';
    }
    if (p === ResetPhase.RolledOver && !Number.isNaN(atMs)) {
      return nowMs - atMs < MIN_MS ? 'Reset just now' : `Reset ${TimeText.ago(nowMs - atMs)}`;
    }
    if (p === ResetPhase.Unknown && (window.kind === WindowKind.FiveHour || window.kind === WindowKind.Weekly)) {
      if (window.usedPercent > 0) {
        return 'Reset time unknown';
      }
      if (brief) {
        return 'Not started';
      }
      return service ? `Starts when you next use ${service}` : 'Starts when you next use it';
    }
    return '';
  },
};
