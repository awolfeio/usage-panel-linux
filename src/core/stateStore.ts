import fs from 'node:fs';
import path from 'node:path';
import { AppLog } from './log';
import { ProviderId, UsageSnapshot } from './models';
import { AppPaths } from './paths';

export type ThemeChoice = 'System' | 'Light' | 'Dark';

export const MIN_WIDGET_OPACITY = 0.4;

export interface AppState {
  snapshots: Partial<Record<ProviderId, UsageSnapshot>>;
  widgetX: number | null;
  widgetY: number | null;
  widgetVisible: boolean;
  theme: ThemeChoice;
  order: ProviderId[];
  collapsed: ProviderId[];
  widgetOpacity: number;
}

export function createDefaultState(): AppState {
  return {
    snapshots: {},
    widgetX: null,
    widgetY: null,
    widgetVisible: true,
    theme: 'System',
    order: [],
    collapsed: [],
    widgetOpacity: 0.85,
  };
}

export function clampOpacity(value: number): number {
  if (!Number.isFinite(value)) {
    return 0.85;
  }
  return Math.min(1.0, Math.max(MIN_WIDGET_OPACITY, value));
}

function normalizeState(raw: Partial<AppState> | null | undefined): AppState {
  const base = createDefaultState();
  if (!raw || typeof raw !== 'object') {
    return base;
  }
  const theme: ThemeChoice = raw.theme === 'Light' || raw.theme === 'Dark' || raw.theme === 'System'
    ? raw.theme
    : 'System';
  return {
    snapshots: raw.snapshots && typeof raw.snapshots === 'object' ? raw.snapshots : {},
    widgetX: typeof raw.widgetX === 'number' && Number.isFinite(raw.widgetX) ? raw.widgetX : null,
    widgetY: typeof raw.widgetY === 'number' && Number.isFinite(raw.widgetY) ? raw.widgetY : null,
    widgetVisible: typeof raw.widgetVisible === 'boolean' ? raw.widgetVisible : true,
    theme,
    order: Array.isArray(raw.order) ? raw.order : [],
    collapsed: Array.isArray(raw.collapsed) ? raw.collapsed : [],
    widgetOpacity: typeof raw.widgetOpacity === 'number' ? clampOpacity(raw.widgetOpacity) : base.widgetOpacity,
  };
}

export class StateStore {
  private readonly filePath: string;

  constructor(filePath: string = AppPaths.stateFile) {
    this.filePath = filePath;
  }

  load(): AppState {
    try {
      if (!fs.existsSync(this.filePath)) {
        return createDefaultState();
      }
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<AppState>;
      return normalizeState(raw);
    } catch (err) {
      AppLog.error('state.json is unreadable; starting fresh', err);
      return createDefaultState();
    }
  }

  save(state: AppState): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const normalized: AppState = {
      ...state,
      widgetOpacity: clampOpacity(state.widgetOpacity),
    };
    const temp = `${this.filePath}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(normalized, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, this.filePath);
  }
}
