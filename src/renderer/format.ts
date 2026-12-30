import { ConnStatus, ProviderId } from '../core/models';
import { TimeText } from '../core/rendering/resetDisplay';

export const COLORS = {
  amber: '#F5A623',
  red: '#E5484D',
  green: '#16A34A',
  grey: '#8A8A8A',
};

export const UsageFormat = {
  brand(id: ProviderId): string {
    switch (id) {
      case ProviderId.Claude:
        return '#D97757';
      case ProviderId.ChatGpt:
        return '#10A37F';
      case ProviderId.Google:
        return '#4C8BF5';
      default:
        return '#7C8AA5';
    }
  },

  brandSoft(id: ProviderId): string {
    const hex = UsageFormat.brand(id).replace('#', '');
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, 0.18)`;
  },

  name(id: ProviderId): string {
    switch (id) {
      case ProviderId.Claude:
        return 'Claude';
      case ProviderId.ChatGpt:
        return 'ChatGPT';
      case ProviderId.Google:
        return 'Google AI';
      default:
        return 'Cursor';
    }
  },

  barColor(id: ProviderId, percent: number): string {
    if (percent >= 95) return COLORS.red;
    if (percent >= 80) return COLORS.amber;
    return UsageFormat.brand(id);
  },

  percent(value: number): string {
    return value > 0 && value < 1 ? '<1%' : `${Math.round(value)}%`;
  },

  ago(ageMs: number): string {
    return TimeText.ago(ageMs);
  },

  statusText(status: ConnStatus): string {
    switch (status) {
      case ConnStatus.NeedsReconnect:
        return 'Sign-in expired';
      case ConnStatus.DataUnavailable:
        return 'Usage unavailable';
      case ConnStatus.NotConnected:
        return 'Not connected';
      default:
        return '';
    }
  },
};
