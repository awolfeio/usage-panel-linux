import type { PanelPayload, UsagePanelApi } from '../main/preload';
import { SettingsView } from './settingsView';
import { UsageView } from './usageView';

declare global {
  interface Window {
    usagePanel: UsagePanelApi;
  }
}

const api = window.usagePanel;
const surfaceParam = new URLSearchParams(window.location.search).get('surface') === 'flyout' ? 'flyout' : 'widget';

const panelEl = document.getElementById('panel')!;
const usageLayer = document.getElementById('usage-layer')!;
const settingsLayer = document.getElementById('settings-layer')!;
const usageContent = document.getElementById('usage-content')!;
const settingsContent = document.getElementById('settings-content')!;
const btnRefresh = document.getElementById('btn-refresh')!;
const btnSettings = document.getElementById('btn-settings')!;
const btnBack = document.getElementById('btn-back')!;

let isSettingsOpen = false;
let latestPayload: PanelPayload | null = null;
let swapTimer: number | null = null;

function applyThemeAndOpacity(isDark: boolean, opacity: number, isWayland: boolean): void {
  document.body.classList.toggle('theme-dark', isDark);
  document.body.classList.toggle('theme-light', !isDark);
  document.body.classList.toggle('wayland-drag', surfaceParam === 'widget' && isWayland);
  const effectiveOpacity = surfaceParam === 'flyout' ? Math.max(opacity, 0.9) : opacity;
  document.documentElement.style.setProperty('--panel-opacity', String(effectiveOpacity));
}

function reportHeight(): void {
  requestAnimationFrame(() => {
    const activeLayer = isSettingsOpen ? settingsLayer : usageLayer;
    const contentHeight = activeLayer.scrollHeight + 36; // + 2 * 18px panel padding
    api.reportHeight(contentHeight + 2); // + 2px border
  });
}

function showSettings(appearance = false): void {
  settingsView.reset(appearance);
  if (isSettingsOpen) {
    reportHeight();
    return;
  }
  isSettingsOpen = true;
  if (swapTimer !== null) window.clearTimeout(swapTimer);
  settingsLayer.hidden = false;
  requestAnimationFrame(() => {
    settingsLayer.classList.add('is-active');
    usageLayer.classList.remove('is-active');
  });
  swapTimer = window.setTimeout(() => {
    usageLayer.hidden = true;
    reportHeight();
  }, 180);
  if (surfaceParam === 'widget') {
    api.setInteractive(true);
  }
  reportHeight();
}

function showUsage(): void {
  if (!isSettingsOpen) {
    return;
  }
  isSettingsOpen = false;
  if (swapTimer !== null) window.clearTimeout(swapTimer);
  usageLayer.hidden = false;
  requestAnimationFrame(() => {
    usageLayer.classList.add('is-active');
    settingsLayer.classList.remove('is-active');
  });
  swapTimer = window.setTimeout(() => {
    settingsLayer.hidden = true;
    reportHeight();
  }, 180);
  if (surfaceParam === 'widget') {
    api.setInteractive(false);
  }
  reportHeight();
}

const usageView = new UsageView(usageContent, {
  onOpenSettings: () => showSettings(false),
  onToggleCollapse: (id) => {
    void api.toggleCollapsed(id);
  },
  onMoveProvider: (id, visibleIndex) => {
    void api.moveProvider(id, visibleIndex);
  },
  onRendered: reportHeight,
});

const settingsView = new SettingsView(settingsContent, {
  onConnect: (id, mode) => api.connect(id, mode),
  onUnlink: (id) => api.unlink(id),
  onSetTheme: (theme) => {
    void api.setTheme(theme);
  },
  onSetOpacity: (opacity) => {
    if (latestPayload) {
      applyThemeAndOpacity(latestPayload.isDark, opacity, latestPayload.isWayland);
    }
    void api.setWidgetOpacity(opacity);
  },
  onSetWidgetVisible: (visible) => {
    void api.setWidgetVisible(visible);
  },
  onSetAutostart: (enabled) => api.setAutostart(enabled),
  onOpenExternal: (url) => {
    void api.openExternal(url);
  },
  onRendered: reportHeight,
});

btnRefresh.addEventListener('click', () => {
  void api.refresh();
});
btnSettings.addEventListener('click', () => showSettings(false));
btnBack.addEventListener('click', () => showUsage());

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && isSettingsOpen) {
    e.preventDefault();
    showUsage();
  }
});

// Custom widget window dragging on X11 (keeps grip drag & buttons completely separate)
if (surfaceParam === 'widget') {
  let dragging = false;

  const isInteractiveTarget = (target: EventTarget | null): boolean => {
    if (!(target instanceof Element)) return false;
    return Boolean(target.closest('button, input, a, label, .grip-handle, .segmented, .toggle-switch'));
  };

  panelEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || latestPayload?.isWayland || isInteractiveTarget(e.target)) {
      return;
    }
    dragging = true;
    panelEl.setPointerCapture(e.pointerId);
    api.startWindowDrag(e.screenX, e.screenY);
  });

  panelEl.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    api.moveWindowDrag(e.screenX, e.screenY);
  });

  const endDrag = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    try {
      panelEl.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    api.endWindowDrag();
  };

  panelEl.addEventListener('pointerup', endDrag);
  panelEl.addEventListener('pointercancel', endDrag);
}

function applyPayload(payload: PanelPayload): void {
  latestPayload = payload;
  applyThemeAndOpacity(payload.isDark, payload.widgetOpacity, payload.isWayland);
  usageView.render(payload);
  settingsView.render(payload);
  reportHeight();
}

api.onStateChanged(applyPayload);
api.onOpacityChanged((opacity) => {
  if (latestPayload) {
    latestPayload = { ...latestPayload, widgetOpacity: opacity };
    applyThemeAndOpacity(latestPayload.isDark, opacity, latestPayload.isWayland);
  }
});
api.onShowView((req) => {
  if (req.view === 'settings') {
    showSettings(Boolean(req.appearance));
  } else {
    showUsage();
  }
});

// Update local countdowns and rolled-over resets every minute
window.setInterval(() => {
  usageView.rerenderLocal();
}, 60_000);

void api.getState().then(applyPayload);
