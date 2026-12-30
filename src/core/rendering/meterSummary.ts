import { UsageWindow, WindowKind } from '../models';

/** Picks what a collapsed section shows: the meter closest to its limit. */
export const MeterSummary = {
  /** The highest-used meter; on a tie, the one listed first (5-hour before weekly). */
  mostConstrained(windows: readonly UsageWindow[]): UsageWindow | null {
    let best: UsageWindow | null = null;
    for (const w of windows) {
      if (best === null || w.usedPercent > best.usedPercent) {
        best = w;
      }
    }
    return best;
  },

  /**
   * For services with several pools (labels like "Gemini 5-hour", "Claude/GPT weekly"):
   * the most constrained meter of each pool, in the pools' original order.
   */
  byPool(windows: readonly UsageWindow[]): Array<{ pool: string; window: UsageWindow }> {
    const groups = new Map<string, UsageWindow[]>();
    for (const w of windows) {
      const p = MeterSummary.pool(w.label);
      const list = groups.get(p);
      if (list) {
        list.push(w);
      } else {
        groups.set(p, [w]);
      }
    }
    const result: Array<{ pool: string; window: UsageWindow }> = [];
    for (const [pool, list] of groups.entries()) {
      const worst = MeterSummary.mostConstrained(list);
      if (worst) {
        result.push({ pool, window: worst });
      }
    }
    return result;
  },

  /** "Gemini 5-hour" → "Gemini". */
  pool(label: string): string {
    const space = label.lastIndexOf(' ');
    return space > 0 ? label.slice(0, space) : label;
  },

  /** A two-letter tag for slim rows: 5h, wk, mo (or the label itself for other windows). */
  tag(window: UsageWindow): string {
    switch (window.kind) {
      case WindowKind.FiveHour:
        return '5h';
      case WindowKind.Weekly:
        return 'wk';
      case WindowKind.Monthly:
        return 'mo';
      default:
        return window.label;
    }
  },
};
