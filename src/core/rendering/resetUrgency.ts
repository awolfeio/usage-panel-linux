import { WindowKind } from '../models';

export enum ResetUrgency {
  Later = 'Later',
  Soon = 'Soon',
  Imminent = 'Imminent',
}

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

export const ResetTiming = {
  /**
   * "Soon" scales with the window: 1.5 h / 1 h for 5-hour windows, 12 h / 1 h for weekly ones,
   * 3 days / 1 day for monthly ones. Unknown kinds are never colored.
   */
  urgency(kind: WindowKind, leftMs: number): ResetUrgency {
    let thresholds: { soon: number; imminent: number } | null = null;
    switch (kind) {
      case WindowKind.FiveHour:
        thresholds = { soon: 1.5 * HOUR_MS, imminent: 1 * HOUR_MS };
        break;
      case WindowKind.Weekly:
        thresholds = { soon: 12 * HOUR_MS, imminent: 1 * HOUR_MS };
        break;
      case WindowKind.Monthly:
        thresholds = { soon: 3 * DAY_MS, imminent: 1 * DAY_MS };
        break;
      default:
        thresholds = null;
    }

    if (!thresholds || leftMs <= 0) {
      return ResetUrgency.Later;
    }
    if (leftMs <= thresholds.imminent) {
      return ResetUrgency.Imminent;
    }
    if (leftMs <= thresholds.soon) {
      return ResetUrgency.Soon;
    }
    return ResetUrgency.Later;
  },
};
