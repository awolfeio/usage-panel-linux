import { Menu, Tray, nativeImage } from 'electron';
import { AppLog } from '../core/log';
import { ConnStatus, UsageSnapshot } from '../core/models';
import { PollingPolicy } from '../core/pollingPolicy';
import { GaugeTone, TrayGauge } from '../core/rendering/trayGauge';

const TRAY_ICON_SIZE = 24;

function providerName(id: string): string {
  switch (id) {
    case 'Claude':
      return 'Claude';
    case 'ChatGpt':
      return 'ChatGPT';
    case 'Google':
      return 'Google AI';
    default:
      return 'Cursor';
  }
}

function formatPercent(value: number): string {
  return value > 0 && value < 1 ? '<1%' : `${Math.round(value)}%`;
}

function statusText(status: ConnStatus): string {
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
}

function buildTooltip(snapshots: readonly UsageSnapshot[]): string {
  const lines = snapshots.map((s) =>
    s.status !== ConnStatus.NeedsReconnect && s.windows.length > 0
      ? `${providerName(s.id)} ${s.windows[0].label} ${formatPercent(s.windows[0].usedPercent)}`
      : `${providerName(s.id)}: ${statusText(s.status)}`,
  );
  const text = ['UsagePanel', ...lines].join('\n');
  return text.length > 120 ? text.slice(0, 120) : text;
}

export interface TrayCallbacks {
  toggleFlyout: () => void;
  refreshNow: () => void;
  showSettings: () => void;
  toggleWidget: () => void;
  isWidgetVisible: () => boolean;
  quit: () => void;
}

/**
 * Linux system tray controller (StatusNotifierItem / AppIndicator):
 * renders a live mini ring gauge with TrayGauge, supports left-click flyout toggle,
 * and includes a menu entry to toggle the panel for DEs (like GNOME AppIndicator)
 * where left-click opens the menu.
 */
export class TrayController {
  private readonly tray: Tray;
  private readonly callbacks: TrayCallbacks;
  private drawnKey: string | null = null;

  constructor(callbacks: TrayCallbacks) {
    this.callbacks = callbacks;
    const initialPng = TrayGauge.renderPng(TRAY_ICON_SIZE, 0, GaugeTone.Idle);
    this.tray = new Tray(nativeImage.createFromBuffer(initialPng));
    this.tray.setToolTip('UsagePanel');
    this.tray.on('click', () => this.callbacks.toggleFlyout());
    this.rebuildMenu();
  }

  update(snapshots: readonly UsageSnapshot[]): void {
    this.rebuildMenu();
    this.tray.setToolTip(buildTooltip(snapshots));

    const nowMs = Date.now();
    const live = snapshots.filter(
      (s) => s.status === ConnStatus.Active && !PollingPolicy.isStale(s, nowMs),
    );
    const worst =
      live.length === 0
        ? null
        : live
            .flatMap((s) => s.windows)
            .reduce((max, w) => Math.max(max, w.usedPercent), 0);
    const tone = TrayGauge.toneFor(worst);
    const rounded = Math.round(worst ?? 0);
    const key = `${TRAY_ICON_SIZE}|${rounded}|${tone}`;

    if (this.drawnKey === key) {
      return;
    }

    const png = TrayGauge.renderPng(TRAY_ICON_SIZE, worst ?? 0, tone);
    this.tray.setImage(nativeImage.createFromBuffer(png));
    this.drawnKey = key;
    AppLog.info(`Tray gauge: ${TRAY_ICON_SIZE}px, ${rounded}%, ${tone}`);
  }

  getBounds(): Electron.Rectangle | null {
    try {
      const b = this.tray.getBounds();
      return b && (b.width > 0 || b.height > 0) ? b : null;
    } catch {
      return null;
    }
  }

  dispose(): void {
    if (!this.tray.isDestroyed()) {
      this.tray.destroy();
    }
  }

  private rebuildMenu(): void {
    const widgetVisible = this.callbacks.isWidgetVisible();
    const menu = Menu.buildFromTemplate([
      {
        label: 'Show / Hide panel',
        click: () => this.callbacks.toggleFlyout(),
      },
      { type: 'separator' },
      {
        label: 'Refresh now',
        click: () => this.callbacks.refreshNow(),
      },
      {
        label: 'Settings…',
        click: () => this.callbacks.showSettings(),
      },
      {
        label: widgetVisible ? 'Hide desktop widget' : 'Show desktop widget',
        click: () => this.callbacks.toggleWidget(),
      },
      { type: 'separator' },
      {
        label: 'Quit UsagePanel',
        click: () => this.callbacks.quit(),
      },
    ]);
    this.tray.setContextMenu(menu);
  }
}
